package com.digitalstables.pauladeployer.utils;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.TimeZone;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import org.json.JSONArray;
import org.json.JSONObject;

// Sends a soil visit to a Teleonome's Field Packet Receiver (framework FieldPacketReceiverMicroController,
// 2026-11-27) as a field packet: a zip with
//   manifest.json  {"Packet Type": "SoilVisit", "Packet Version": 1, "Packet Id", "Sender": "Paula", "Created",
//                   "Files": {name: sha256}}
//   data.json      the visit (visit.json), photo names rewritten to photos/<file>
//   photos/photo_N.jpg
// POSTed with the header X-Totp-Code: Paula's current TOTP code (GetCommandCode - the customer's shared secret,
// the same one the Teleonome has in its Secret File). The Packet Id is made once and kept in visit.json, so
// sending a visit again is harmless: the receiver answers "Already Received".
public class FieldPacketSender {

	public static final String DEFAULT_RECEIVER = "http://annabelle-teleonome.local:8095/fieldpacket";
	private static final int TIMEOUT_MS = 30000;

	public static byte[] buildSoilVisitPacket(JSONObject visit, File visitDir, String packetId) throws IOException {
		Map<String, byte[]> files = new LinkedHashMap<String, byte[]>();
		JSONObject data = new JSONObject(visit.toString());
		data.remove("sent");
		JSONArray photos = data.optJSONArray("photos");
		JSONArray sentPhotos = new JSONArray();
		if (photos != null) {
			for (int i = 0; i < photos.length(); i++) {
				JSONObject p = photos.getJSONObject(i);
				File f = SoilVisits.file(visit.optString("id"), p.optString("file"));
				if (f == null) continue;  // a photo that never finished uploading
				String name = "photos/" + f.getName();
				files.put(name, Files.readAllBytes(f.toPath()));
				JSONObject sp = new JSONObject(p.toString());
				sp.put("file", name);
				sentPhotos.put(sp);
			}
		}
		data.put("photos", sentPhotos);
		files.put("data.json", data.toString(2).getBytes(StandardCharsets.UTF_8));

		JSONObject hashes = new JSONObject();
		for (Map.Entry<String, byte[]> e : files.entrySet()) hashes.put(e.getKey(), sha256(e.getValue()));
		SimpleDateFormat iso = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'");
		iso.setTimeZone(TimeZone.getTimeZone("UTC"));
		JSONObject manifest = new JSONObject();
		manifest.put("Packet Type", "SoilVisit");
		manifest.put("Packet Version", 1);
		manifest.put("Packet Id", packetId);
		manifest.put("Sender", "Paula");
		manifest.put("Created", visit.optString("createdUtc", iso.format(new Date(visitDir.lastModified()))));
		manifest.put("Files", hashes);

		ByteArrayOutputStream out = new ByteArrayOutputStream();
		try (ZipOutputStream zip = new ZipOutputStream(out)) {
			zip.putNextEntry(new ZipEntry("manifest.json"));
			zip.write(manifest.toString(2).getBytes(StandardCharsets.UTF_8));
			zip.closeEntry();
			for (Map.Entry<String, byte[]> e : files.entrySet()) {
				zip.putNextEntry(new ZipEntry(e.getKey()));
				zip.write(e.getValue());
				zip.closeEntry();
			}
		}
		return out.toByteArray();
	}

	// A care round (CareRounds, 2026-12-04) as a CareRound field packet: manifest.json + data.json, no photos
	// (framework CareRoundPacketProcessor).
	public static byte[] buildCareRoundPacket(JSONObject round, String packetId) throws IOException {
		byte[] data = CareRounds.packetData(round).toString(2).getBytes(StandardCharsets.UTF_8);
		JSONObject manifest = new JSONObject();
		manifest.put("Packet Type", "CareRound");
		manifest.put("Packet Version", 1);
		manifest.put("Packet Id", packetId);
		manifest.put("Sender", "Paula");
		manifest.put("Created", round.optString("createdUtc"));
		manifest.put("Files", new JSONObject().put("data.json", sha256(data)));
		ByteArrayOutputStream out = new ByteArrayOutputStream();
		try (ZipOutputStream zip = new ZipOutputStream(out)) {
			zip.putNextEntry(new ZipEntry("manifest.json"));
			zip.write(manifest.toString(2).getBytes(StandardCharsets.UTF_8));
			zip.closeEntry();
			zip.putNextEntry(new ZipEntry("data.json"));
			zip.write(data);
			zip.closeEntry();
		}
		return out.toByteArray();
	}

	// What the receiver says about a packet now: GET <receiver>/<packet id> -> {"State": "Inbox" | "Ingested" |
	// "Rejected" | "Unknown", "Reason"?}. No code needed: it tells only the state.
	public static JSONObject state(String receiverUrl, String packetId) throws IOException {
		HttpURLConnection c = (HttpURLConnection) new URL(receiverUrl.replaceAll("/+$", "") + "/" + packetId).openConnection();
		c.setConnectTimeout(8000);
		c.setReadTimeout(8000);
		int status = c.getResponseCode();
		InputStream in = status < 400 ? c.getInputStream() : c.getErrorStream();
		String body = in == null ? "" : new String(readAll(in), StandardCharsets.UTF_8);
		try {
			return new JSONObject(body);
		} catch (Exception e) {
			throw new IOException("not a Field Packet Receiver answer (HTTP " + status + "): " + body);
		}
	}

	// POSTs the packet; returns {"httpStatus", "Status", "Reason"?, ...} from the receiver.
	public static JSONObject post(String receiverUrl, byte[] packet, String totpCode) throws IOException {
		HttpURLConnection c = (HttpURLConnection) new URL(receiverUrl).openConnection();
		c.setConnectTimeout(TIMEOUT_MS);
		c.setReadTimeout(TIMEOUT_MS);
		c.setRequestMethod("POST");
		c.setDoOutput(true);
		c.setRequestProperty("Content-Type", "application/zip");
		c.setRequestProperty("X-Totp-Code", totpCode);
		c.setFixedLengthStreamingMode(packet.length);
		try (OutputStream o = c.getOutputStream()) {
			o.write(packet);
		}
		int status = c.getResponseCode();
		InputStream in = status < 400 ? c.getInputStream() : c.getErrorStream();
		String body = in == null ? "" : new String(readAll(in), StandardCharsets.UTF_8);
		JSONObject reply;
		try {
			reply = new JSONObject(body);
		} catch (Exception e) {
			reply = new JSONObject().put("Status", "Error").put("Reason", "not a Field Packet Receiver answer: " + body);
		}
		reply.put("httpStatus", status);
		return reply;
	}

	private static byte[] readAll(InputStream in) throws IOException {
		ByteArrayOutputStream out = new ByteArrayOutputStream();
		byte[] buf = new byte[8192];
		int n;
		while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
		return out.toByteArray();
	}

	private static String sha256(byte[] data) {
		try {
			byte[] d = MessageDigest.getInstance("SHA-256").digest(data);
			StringBuilder sb = new StringBuilder();
			for (byte b : d) sb.append(String.format("%02x", b));
			return sb.toString();
		} catch (Exception e) {
			throw new IllegalStateException(e);
		}
	}
}
