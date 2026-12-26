package com.androtesting.host.adb;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.SSLSocket;

/**
 * A wireless-debugging connection from this phone to its own adbd, the way a computer's
 * `adb connect` works: CNXN, switch to TLS with our paired key, then open "shell:" streams.
 * One stream at a time, which is all we need to start our helper.
 */
public final class AdbConnection implements Closeable {
    private static final int CNXN = 0x4e584e43, STLS = 0x534c5453, AUTH = 0x48545541,
            OPEN = 0x4e45504f, OKAY = 0x59414b4f, WRTE = 0x45545257, CLSE = 0x45534c43;
    private static final int VERSION = 0x01000001, STLS_VERSION = 0x01000000, MAX_DATA = 1024 * 1024;

    private final Socket socket;
    private final DataInputStream in;
    private final OutputStream out;
    private int nextId = 1;

    /** The phone's adbd didn't accept our key: not paired yet, or the pairing was revoked. */
    public static final class NotPaired extends IOException {
        NotPaired(String why) { super(why); }
    }

    public static AdbConnection open(AdbKey key, String host, int port) throws Exception {
        Socket plain = new Socket();
        try {
            plain.connect(new InetSocketAddress(host, port), 10_000);
            plain.setSoTimeout(15_000);
            plain.setTcpNoDelay(true);
            DataInputStream pin = new DataInputStream(plain.getInputStream());
            OutputStream pout = plain.getOutputStream();
            write(pout, CNXN, VERSION, MAX_DATA, "host::\0".getBytes(StandardCharsets.US_ASCII));
            Message m = read(pin);
            if (m.command == AUTH) throw new NotPaired("adbd asked for the old key check instead of TLS");
            if (m.command != STLS) throw new IOException("unexpected reply " + Integer.toHexString(m.command));
            write(pout, STLS, STLS_VERSION, 0, new byte[0]);

            SSLSocket tls = (SSLSocket) key.tls().getSocketFactory().createSocket(plain, host, port, true);
            tls.setEnabledProtocols(new String[]{"TLSv1.3"});
            tls.setUseClientMode(true);
            try {
                tls.startHandshake();
            } catch (IOException e) {
                throw new NotPaired("TLS refused: " + e.getMessage());
            }
            DataInputStream in = new DataInputStream(tls.getInputStream());
            OutputStream out = tls.getOutputStream();
            Message hello;
            try {
                hello = read(in);
            } catch (IOException e) {
                throw new NotPaired("closed after TLS: " + e.getMessage()); // adbd drops keys it doesn't know here
            }
            if (hello.command != CNXN) throw new IOException("unexpected reply " + Integer.toHexString(hello.command));
            tls.setSoTimeout(0);
            return new AdbConnection(tls, in, out);
        } catch (Exception e) {
            plain.close();
            throw e;
        }
    }

    private AdbConnection(Socket socket, DataInputStream in, OutputStream out) {
        this.socket = socket;
        this.in = in;
        this.out = out;
    }

    /** Runs a shell command and returns everything it printed, once it exits. */
    public String run(String command) throws IOException {
        ByteArrayOutputStream all = new ByteArrayOutputStream();
        try (Stream s = shell(command)) {
            byte[] buf = new byte[8192];
            for (int n; (n = s.read(buf)) > 0; ) all.write(buf, 0, n);
        }
        return all.toString("UTF-8");
    }

    /** Opens "shell:command" and returns its output as it comes. */
    public synchronized Stream shell(String command) throws IOException {
        int local = nextId++;
        write(out, OPEN, local, 0, ("shell:" + command + "\0").getBytes(StandardCharsets.UTF_8));
        while (true) {
            Message m = read(in);
            if (m.command == OKAY && m.arg1 == local) return new Stream(local, m.arg0);
            if (m.command == CLSE && m.arg1 == local) throw new IOException("adbd refused to open the shell");
        }
    }

    /** One open stream; read() returns -1 when the command has finished. */
    public final class Stream extends InputStream {
        private final int local, remote;
        private byte[] pending = new byte[0];
        private int at;
        private boolean closed;

        Stream(int local, int remote) { this.local = local; this.remote = remote; }

        @Override public int read() throws IOException {
            byte[] one = new byte[1];
            return read(one, 0, 1) <= 0 ? -1 : one[0] & 0xff;
        }

        @Override public int read(byte[] b, int off, int len) throws IOException {
            while (at >= pending.length) {
                if (closed) return -1;
                Message m = AdbConnection.read(in);
                if (m.arg1 != local) continue;
                if (m.command == WRTE) {
                    pending = m.data;
                    at = 0;
                    write(out, OKAY, local, remote, new byte[0]);
                } else if (m.command == CLSE) {
                    closed = true;
                    write(out, CLSE, local, remote, new byte[0]);
                }
            }
            int n = Math.min(len, pending.length - at);
            System.arraycopy(pending, at, b, off, n);
            at += n;
            return n;
        }

        @Override public void close() throws IOException {
            if (!closed) {
                closed = true;
                write(out, CLSE, local, remote, new byte[0]);
            }
        }
    }

    @Override public void close() throws IOException { socket.close(); }

    // --- the adb message format: six little-endian words, then the data

    private static final class Message {
        int command, arg0, arg1;
        byte[] data;
    }

    private static void write(OutputStream out, int command, int arg0, int arg1, byte[] data) throws IOException {
        int sum = 0;
        for (byte b : data) sum += b & 0xff;
        byte[] header = new byte[24];
        int[] words = {command, arg0, arg1, data.length, sum, ~command};
        for (int i = 0; i < 6; i++) for (int j = 0; j < 4; j++) header[i * 4 + j] = (byte) (words[i] >>> (8 * j));
        synchronized (out) {
            out.write(header);
            out.write(data);
            out.flush();
        }
    }

    private static Message read(DataInputStream in) throws IOException {
        byte[] header = new byte[24];
        in.readFully(header);
        int[] w = new int[6];
        for (int i = 0; i < 6; i++)
            w[i] = (header[i * 4] & 0xff) | (header[i * 4 + 1] & 0xff) << 8 | (header[i * 4 + 2] & 0xff) << 16 | (header[i * 4 + 3] & 0xff) << 24;
        if (w[5] != ~w[0]) throw new IOException("garbled adb message");
        if (w[3] < 0 || w[3] > MAX_DATA) throw new IOException("adb message too large");
        Message m = new Message();
        m.command = w[0];
        m.arg0 = w[1];
        m.arg1 = w[2];
        m.data = new byte[w[3]];
        in.readFully(m.data);
        return m;
    }
}
