package com.androtesting.host.adb;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.math.BigInteger;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Base64;

import javax.net.ssl.KeyManager;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509ExtendedKeyManager;
import javax.net.ssl.X509TrustManager;

/**
 * This phone's ADB identity: an RSA key, kept in our app's private files, with a self-signed
 * certificate for TLS. Pairing hands its public half to adbd; later connections prove we hold it.
 */
public final class AdbKey {
    public final PrivateKey privateKey;
    public final X509Certificate certificate;
    public final String name;

    private AdbKey(PrivateKey privateKey, X509Certificate certificate, String name) {
        this.privateKey = privateKey;
        this.certificate = certificate;
        this.name = name;
    }

    /** Loads the key from [dir], making one the first time. */
    public static synchronized AdbKey load(File dir, String name) throws Exception {
        File keyFile = new File(dir, "adb_key.pk8"), certFile = new File(dir, "adb_key.crt");
        if (keyFile.exists() && certFile.exists()) {
            PrivateKey key = KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(Files.readAllBytes(keyFile.toPath())));
            X509Certificate cert = (X509Certificate) CertificateFactory.getInstance("X.509")
                    .generateCertificate(new java.io.ByteArrayInputStream(Files.readAllBytes(certFile.toPath())));
            return new AdbKey(key, cert, name);
        }
        KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
        gen.initialize(2048);
        KeyPair pair = gen.generateKeyPair();
        byte[] cert = selfSigned(pair, name);
        dir.mkdirs();
        write(new File(dir, "adb_key.pk8.tmp"), pair.getPrivate().getEncoded(), keyFile);
        write(new File(dir, "adb_key.crt.tmp"), cert, certFile);
        return load(dir, name);
    }

    private static void write(File tmp, byte[] data, File to) throws Exception {
        try (FileOutputStream out = new FileOutputStream(tmp)) { out.write(data); }
        if (!tmp.renameTo(to)) throw new java.io.IOException("could not save " + to);
    }

    /** The public key as adbd stores it in adb_keys: base64 of its own struct, a space, a name. */
    public String adbPublicKey() {
        RSAPublicKey pub = (RSAPublicKey) certificate.getPublicKey();
        BigInteger n = pub.getModulus();
        int words = 2048 / 32;
        BigInteger r32 = BigInteger.ONE.shiftLeft(32);
        long n0inv = r32.subtract(n.mod(r32).modInverse(r32)).longValue();
        BigInteger rr = BigInteger.ONE.shiftLeft(4096).mod(n);
        byte[] out = new byte[4 + 4 + 256 + 256 + 4];
        putInt(out, 0, words);
        putInt(out, 4, (int) n0inv);
        System.arraycopy(Spake2.toLittleEndian(n, 256), 0, out, 8, 256);
        System.arraycopy(Spake2.toLittleEndian(rr, 256), 0, out, 264, 256);
        putInt(out, 520, pub.getPublicExponent().intValue());
        return Base64.getEncoder().encodeToString(out) + " " + name;
    }

    private static void putInt(byte[] b, int at, int v) {
        for (int i = 0; i < 4; i++) b[at + i] = (byte) (v >>> (8 * i));
    }

    /** A TLS context that shows our certificate and accepts adbd's (we only talk to this phone). */
    public SSLContext tls() throws Exception {
        SSLContext context = SSLContext.getInstance("TLSv1.3");
        context.init(new KeyManager[]{keyManager()}, new TrustManager[]{trustAll()}, new SecureRandom());
        return context;
    }

    private X509ExtendedKeyManager keyManager() {
        return new X509ExtendedKeyManager() {
            @Override public String[] getClientAliases(String keyType, Principal[] issuers) { return new String[]{"adb"}; }
            @Override public String chooseClientAlias(String[] keyType, Principal[] issuers, Socket socket) { return "adb"; }
            @Override public String chooseEngineClientAlias(String[] keyType, Principal[] issuers, SSLEngine engine) { return "adb"; }
            @Override public String[] getServerAliases(String keyType, Principal[] issuers) { return null; }
            @Override public String chooseServerAlias(String keyType, Principal[] issuers, Socket socket) { return null; }
            @Override public X509Certificate[] getCertificateChain(String alias) { return new X509Certificate[]{certificate}; }
            @Override public PrivateKey getPrivateKey(String alias) { return privateKey; }
        };
    }

    private static X509TrustManager trustAll() {
        return new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) {}
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) {}
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        };
    }

    // --- a minimal X.509 v3 certificate, written in DER by hand (no extra library needed)

    private static byte[] selfSigned(KeyPair pair, String name) throws Exception {
        byte[] sha256WithRsa = seq(oid(new int[]{1, 2, 840, 113549, 1, 1, 11}), new byte[]{0x05, 0x00});
        byte[] subject = seq(set(seq(oid(new int[]{2, 5, 4, 3}), tlv(0x0c, name.getBytes(StandardCharsets.UTF_8)))));
        byte[] validity = seq(tlv(0x18, "20240101000000Z".getBytes(StandardCharsets.US_ASCII)),
                tlv(0x18, "20540101000000Z".getBytes(StandardCharsets.US_ASCII)));
        byte[] serial = new byte[16];
        new SecureRandom().nextBytes(serial);
        serial[0] &= 0x7f;
        byte[] tbs = seq(
                tlv(0xa0, tlv(0x02, new byte[]{2})),
                tlv(0x02, serial),
                sha256WithRsa, subject, validity, subject,
                pair.getPublic().getEncoded());
        Signature signer = Signature.getInstance("SHA256withRSA");
        signer.initSign(pair.getPrivate());
        signer.update(tbs);
        byte[] signature = signer.sign();
        byte[] bits = new byte[signature.length + 1];
        System.arraycopy(signature, 0, bits, 1, signature.length);
        return seq(tbs, sha256WithRsa, tlv(0x03, bits));
    }

    private static byte[] seq(byte[]... parts) { return tlv(0x30, concat(parts)); }
    private static byte[] set(byte[]... parts) { return tlv(0x31, concat(parts)); }

    private static byte[] oid(int[] arcs) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(arcs[0] * 40 + arcs[1]);
        for (int i = 2; i < arcs.length; i++) {
            int v = arcs[i];
            byte[] tmp = new byte[5];
            int n = 0;
            do { tmp[n++] = (byte) (v & 0x7f); v >>>= 7; } while (v != 0);
            for (int j = n - 1; j >= 0; j--) out.write(tmp[j] | (j > 0 ? 0x80 : 0));
        }
        return tlv(0x06, out.toByteArray());
    }

    private static byte[] tlv(int tag, byte[] value) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(tag);
        int len = value.length;
        if (len < 0x80) out.write(len);
        else if (len < 0x100) { out.write(0x81); out.write(len); }
        else if (len < 0x10000) { out.write(0x82); out.write(len >> 8); out.write(len); }
        else { out.write(0x83); out.write(len >> 16); out.write(len >> 8); out.write(len); }
        out.write(value, 0, value.length);
        return out.toByteArray();
    }

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] p : parts) out.write(p, 0, p.length);
        return out.toByteArray();
    }
}
