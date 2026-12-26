package com.androtesting.host.adb;

import android.net.ssl.SSLSockets;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.SSLSocket;

/**
 * "Pair device with pairing code", from our side: what a computer's `adb pair` does, done by the
 * phone with itself. After it, adbd trusts our key and [AdbConnection] can connect.
 *
 * Follows AOSP's adb/pairing_connection and pairing_auth: TLS 1.3, then SPAKE2 on the 6-digit
 * code plus the TLS session's exported key, then each side sends its identity under AES-GCM.
 */
public final class AdbPairing {
    private static final byte[] CLIENT_NAME = "adb pair client\0".getBytes(StandardCharsets.US_ASCII);
    private static final byte[] SERVER_NAME = "adb pair server\0".getBytes(StandardCharsets.US_ASCII);
    private static final String EXPORT_LABEL = "adb-label\0";
    private static final byte[] HKDF_INFO = "adb pairing_auth aes-128-gcm key".getBytes(StandardCharsets.US_ASCII);
    private static final int VERSION = 1, SPAKE2_MSG = 0, PEER_INFO = 1;
    private static final int PEER_INFO_SIZE = 8192, MAX_PAYLOAD = 2 * PEER_INFO_SIZE;

    /** Thrown when the phone turned the code down: usually a typo or an expired code. */
    public static final class WrongCode extends IOException {
        WrongCode() { super("the pairing code was not accepted"); }
    }

    public static void pair(AdbKey key, String host, int port, String code) throws Exception {
        try (Socket plain = new Socket()) {
            plain.connect(new InetSocketAddress(host, port), 10_000);
            plain.setSoTimeout(30_000);
            SSLSocket tls = (SSLSocket) key.tls().getSocketFactory().createSocket(plain, host, port, true);
            tls.setEnabledProtocols(new String[]{"TLSv1.3"});
            tls.setUseClientMode(true);
            tls.startHandshake();
            byte[] exported = SSLSockets.exportKeyingMaterial(tls, EXPORT_LABEL, null, 64);

            byte[] digits = code.trim().getBytes(StandardCharsets.US_ASCII);
            byte[] password = new byte[digits.length + exported.length];
            System.arraycopy(digits, 0, password, 0, digits.length);
            System.arraycopy(exported, 0, password, digits.length, exported.length);

            DataInputStream in = new DataInputStream(tls.getInputStream());
            OutputStream out = tls.getOutputStream();

            Spake2 spake = new Spake2(Spake2.ALICE, CLIENT_NAME, SERVER_NAME);
            send(out, SPAKE2_MSG, spake.generateMessage(password));
            byte[] theirs = receive(in, SPAKE2_MSG);
            byte[] keyMaterial;
            try {
                keyMaterial = spake.processMessage(theirs);
            } catch (IllegalArgumentException e) {
                throw new WrongCode();
            }
            Gcm gcm = new Gcm(hkdf(keyMaterial, HKDF_INFO, 16));

            byte[] info = new byte[PEER_INFO_SIZE]; // type 0 (RSA public key), then the key text
            byte[] text = key.adbPublicKey().getBytes(StandardCharsets.UTF_8);
            System.arraycopy(text, 0, info, 1, Math.min(text.length, PEER_INFO_SIZE - 2));
            send(out, PEER_INFO, gcm.seal(info));
            byte[] reply;
            try {
                reply = receive(in, PEER_INFO);
            } catch (java.io.EOFException e) {
                throw new WrongCode(); // adbd hangs up when our encrypted identity doesn't open
            }
            try {
                gcm.open(reply);
            } catch (javax.crypto.AEADBadTagException e) {
                throw new WrongCode();
            }
        }
    }

    private static void send(OutputStream out, int type, byte[] payload) throws IOException {
        byte[] header = {(byte) VERSION, (byte) type,
                (byte) (payload.length >>> 24), (byte) (payload.length >>> 16), (byte) (payload.length >>> 8), (byte) payload.length};
        out.write(header);
        out.write(payload);
        out.flush();
    }

    private static byte[] receive(DataInputStream in, int type) throws IOException {
        int version = in.readUnsignedByte(), got = in.readUnsignedByte(), size = in.readInt();
        if (version != VERSION || got != type || size <= 0 || size > MAX_PAYLOAD)
            throw new IOException("unexpected pairing reply (version " + version + ", type " + got + ", " + size + " bytes)");
        byte[] payload = new byte[size];
        in.readFully(payload);
        return payload;
    }

    /** HKDF-SHA256 with no salt. */
    static byte[] hkdf(byte[] secret, byte[] info, int length) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(new byte[32], "HmacSHA256"));
        byte[] prk = mac.doFinal(secret);
        mac.init(new SecretKeySpec(prk, "HmacSHA256"));
        byte[] out = new byte[length], block = new byte[0];
        int done = 0;
        for (int i = 1; done < length; i++) {
            mac.update(block);
            mac.update(info);
            mac.update((byte) i);
            block = mac.doFinal();
            int n = Math.min(block.length, length - done);
            System.arraycopy(block, 0, out, done, n);
            done += n;
        }
        return out;
    }

    /** AES-128-GCM with a counter nonce per direction, as pairing_auth's Aes128Gcm. */
    private static final class Gcm {
        private final SecretKeySpec key;
        private long sent, received;

        Gcm(byte[] key) { this.key = new SecretKeySpec(key, "AES"); }

        byte[] seal(byte[] plain) throws Exception {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(128, nonce(sent++)));
            return c.doFinal(plain);
        }

        byte[] open(byte[] sealed) throws Exception {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, nonce(received++)));
            return c.doFinal(sealed);
        }

        private static byte[] nonce(long counter) {
            byte[] n = new byte[12];
            for (int i = 0; i < 8; i++) n[i] = (byte) (counter >>> (8 * i));
            return n;
        }
    }
}
