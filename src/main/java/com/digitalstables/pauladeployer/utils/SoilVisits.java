package com.digitalstables.pauladeployer.utils;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.TreeSet;

import org.json.JSONArray;
import org.json.JSONObject;

// Soil test visits (2026-11-27, "Test Soil Sensor"): one folder per visit to a plant, the start of a
// plant's "patient record" -
//   /home/pi/paulauploader/soiltests/<yyyy-MM-dd_HHmmss>_<plant>/visit.json
//                                                               /photo_1.jpg, photo_2.jpg, ...
// visit.json: {id, plant, note, savedAt, probeAddress, readings:[{time, address, moist, temp, ph, ec, n, p, k,
// salt, raw}], photos:[{file, takenAt, uploadedAt}]}. Plain files on purpose: a visit can be copied as a
// folder to wherever the record ends up living (Annabelle's Pi), or handed to an LLM as-is.
// Browsable at http://<paula>/soiltests/ (SoilVisitServlet).
public class SoilVisits {

	public static final File ROOT = new File(Constants.PAULAUPLOADER_HOME, "soiltests");
	public static final String VISIT_FILE = "visit.json";
	private static final String NAME_PATTERN = "[A-Za-z0-9_.-]+";
	private static final int MAX_PHOTO_BYTES = 8 * 1024 * 1024;

	// Saves a new visit, returns its id.
	public static synchronized String create(JSONObject visit) throws IOException {
		String plant = visit.optString("plant", "").trim();
		if (plant.isEmpty()) throw new IOException("no plant name");
		String slug = plant.replaceAll("[^A-Za-z0-9_-]+", "_").replaceAll("^_+|_+$", "");
		if (slug.length() > 40) slug = slug.substring(0, 40);
		String base = FieldCaptures.format("yyyy-MM-dd_HHmmss") + (slug.isEmpty() ? "" : "_" + slug);
		File dir = new File(ROOT, base);
		for (int i = 2; dir.exists(); i++) dir = new File(ROOT, base + "_" + i);
		if (!dir.mkdirs()) throw new IOException("cannot create " + dir);
		JSONObject out = new JSONObject();
		out.put("id", dir.getName());
		out.put("plant", plant);
		out.put("note", visit.optString("note", ""));
		out.put("savedAt", FieldCaptures.format("yyyy-MM-dd HH:mm:ss z"));
		out.put("clientTime", visit.optString("clientTime", ""));
		out.put("probeAddress", visit.optInt("probeAddress", 2));
		// 2026-11-27, Annabelle's Field Records: the existing plant or bed it is for (record id), or a new one's type and
		// suggested area; "arrivals" = leave it in Arrivals anyway. Sent as they are in the packet's data.json.
		if (!visit.optString("target", "").isEmpty()) out.put("target", visit.optString("target"));
		if (visit.optBoolean("arrivals", false)) out.put("arrivals", true);
		out.put("subjectType", "Bed".equals(visit.optString("subjectType")) ? "Bed" : "Plant");
		if (!visit.optString("area", "").isEmpty()) out.put("area", visit.optString("area"));
		out.put("readings", visit.optJSONArray("readings") == null ? new JSONArray() : visit.getJSONArray("readings"));
		out.put("photos", new JSONArray());
		java.text.SimpleDateFormat iso = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'");
		iso.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
		out.put("createdUtc", iso.format(new java.util.Date()));
		write(dir, out);
		return dir.getName();
	}

	// The visit's field packet id (FieldPacketSender), made the first time it is sent and kept, so a re-send is
	// recognised by the receiver.
	public static synchronized String packetId(String id) throws IOException {
		JSONObject visit = read(id);
		String packetId = visit.optString("packetId", "");
		if (packetId.isEmpty()) {
			packetId = java.util.UUID.randomUUID().toString();
			visit.put("packetId", packetId);
			write(dir(id), visit);
		}
		return packetId;
	}

	// What the receiver answered, kept in visit.json as "sent": {at, receiver, status, reason?}.
	public static synchronized void markSent(String id, String receiver, JSONObject reply) throws IOException {
		JSONObject visit = read(id);
		JSONObject sent = new JSONObject();
		sent.put("at", FieldCaptures.format("yyyy-MM-dd HH:mm:ss z"));
		sent.put("receiver", receiver);
		sent.put("status", reply.optString("Status"));
		if (reply.has("Reason")) sent.put("reason", reply.optString("Reason"));
		visit.put("sent", sent);
		write(dir(id), visit);
	}

	// Adds one JPEG to a visit, returns its file name.
	public static synchronized String addPhoto(String id, byte[] jpeg, String takenAt) throws IOException {
		File dir = dir(id);
		if (dir == null) throw new IOException("no visit " + id);
		if (jpeg.length < 4 || jpeg.length > MAX_PHOTO_BYTES || (jpeg[0] & 0xFF) != 0xFF || (jpeg[1] & 0xFF) != 0xD8)
			throw new IOException("not a JPEG");
		JSONObject visit = read(id);
		JSONArray photos = visit.getJSONArray("photos");
		String name = "photo_" + (photos.length() + 1) + ".jpg";
		for (int i = photos.length() + 2; new File(dir, name).exists(); i++) name = "photo_" + i + ".jpg";
		Files.write(new File(dir, name).toPath(), jpeg);
		JSONObject p = new JSONObject();
		p.put("file", name);
		p.put("takenAt", takenAt == null ? "" : takenAt);
		p.put("uploadedAt", FieldCaptures.format("yyyy-MM-dd HH:mm:ss z"));
		photos.put(p);
		write(dir, visit);
		return name;
	}

	public static JSONObject read(String id) throws IOException {
		File dir = dir(id);
		if (dir == null) throw new IOException("no visit " + id);
		return new JSONObject(new String(Files.readAllBytes(new File(dir, VISIT_FILE).toPath()), StandardCharsets.UTF_8));
	}

	// Every visit, newest first.
	public static List<JSONObject> all() {
		List<JSONObject> list = new ArrayList<JSONObject>();
		File[] dirs = ROOT.listFiles(f -> f.isDirectory() && new File(f, VISIT_FILE).isFile());
		if (dirs == null) return list;
		Arrays.sort(dirs, (a, b) -> b.getName().compareTo(a.getName()));
		for (File d : dirs) {
			try {
				list.add(read(d.getName()));
			} catch (Exception e) {
				// a half-written or hand-edited visit.json - skipped, the folder is still there
			}
		}
		return list;
	}

	// The plant names used so far, for the page's suggestions.
	public static JSONArray plants() {
		TreeSet<String> names = new TreeSet<String>(String.CASE_INSENSITIVE_ORDER);
		for (JSONObject v : all()) names.add(v.optString("plant"));
		return new JSONArray(names);
	}

	// A visit's folder, or null - never a path outside ROOT.
	public static File dir(String id) {
		if (id == null || !id.matches(NAME_PATTERN) || id.startsWith(".")) return null;
		File d = new File(ROOT, id);
		return new File(d, VISIT_FILE).isFile() ? d : null;
	}

	// A file in a visit's folder, or null.
	public static File file(String id, String name) {
		File d = dir(id);
		if (d == null || name == null || !name.matches(NAME_PATTERN) || name.startsWith(".")) return null;
		File f = new File(d, name);
		return f.isFile() ? f : null;
	}

	private static void write(File dir, JSONObject visit) throws IOException {
		File tmp = new File(dir, VISIT_FILE + ".tmp");
		Files.write(tmp.toPath(), visit.toString(2).getBytes(StandardCharsets.UTF_8));
		Files.move(tmp.toPath(), new File(dir, VISIT_FILE).toPath(), StandardCopyOption.REPLACE_EXISTING);
	}
}
