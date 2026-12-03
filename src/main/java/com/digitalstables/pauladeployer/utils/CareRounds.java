package com.digitalstables.pauladeployer.utils;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import org.json.JSONArray;
import org.json.JSONObject;

// Care rounds (2026-12-04): one walk through an area of Annabelle's Field Records, watering and feeding many trees,
// entered on the phone (on Paula's own WiFi in the orchard) and sent to Annabelle as ONE CareRound field packet with
// Paula's code - twenty trees used to be forty popups and forty codes. Kept on the Pi until Annabelle has it:
//   /home/pi/paulauploader/careround/<yyyy-MM-dd_HHmmss>_<area>/round.json
//   /home/pi/paulauploader/careround/subjects.json   the last plants/beds/inputs Annabelle gave, for out of range
// round.json: {id, area, time ("yyyy-MM-dd HH:mm", local), note, savedAt, createdUtc,
//              entries: [{target, name, litres?, inputs?: [{inputId, name, amount, unit}], note?}],
//              packetId (made at the first send), sent: {at, receiver, status, reason?},
//              state: {checkedAt, state: Inbox|Ingested|Rejected|Unknown, reason?}}
// The packet's data.json is round.json without packetId/sent/state (framework CareRoundPacketProcessor).
public class CareRounds {

	public static final File ROOT = new File(Constants.PAULAUPLOADER_HOME, "careround");
	public static final String ROUND_FILE = "round.json";
	public static final File SUBJECTS_CACHE = new File(ROOT, "subjects.json");
	private static final String NAME_PATTERN = "[A-Za-z0-9_.-]+";
	private static final String[] UNITS = { "g", "kg", "ml", "L" };
	public static final int MAX_ENTRIES = 400;

	// Saves a new round (id empty) or replaces one that Annabelle hasn't taken yet; returns its id.
	public static synchronized String save(String id, JSONObject given) throws IOException {
		JSONObject round = clean(given);
		File dir;
		if (id == null || id.isEmpty()) {
			String slug = round.optString("area").replaceAll("[^A-Za-z0-9_-]+", "_").replaceAll("^_+|_+$", "");
			if (slug.length() > 30) slug = slug.substring(0, 30);
			String base = FieldCaptures.format("yyyy-MM-dd_HHmmss") + (slug.isEmpty() ? "" : "_" + slug);
			dir = new File(ROOT, base);
			for (int i = 2; dir.exists(); i++) dir = new File(ROOT, base + "_" + i);
			if (!dir.mkdirs()) throw new IOException("cannot create " + dir);
			java.text.SimpleDateFormat iso = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'");
			iso.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
			round.put("createdUtc", iso.format(new java.util.Date()));
		} else {
			dir = dir(id);
			if (dir == null) throw new IOException("no round " + id);
			JSONObject old = read(id);
			if (!editable(old)) throw new IOException("Annabelle already has this round - it can't be changed here any more");
			round.put("createdUtc", old.optString("createdUtc"));
			// the same packet id: Annabelle replaces a rejected packet when it comes again
			if (old.has("packetId")) round.put("packetId", old.optString("packetId"));
		}
		round.put("id", dir.getName());
		round.put("savedAt", FieldCaptures.format("yyyy-MM-dd HH:mm:ss z"));
		write(dir, round);
		return dir.getName();
	}

	// Not sent, or sent and refused (at reception or later in the Async Cycle): it can be changed and sent again.
	public static boolean editable(JSONObject r) {
		JSONObject sent = r.optJSONObject("sent");
		if (sent == null) return true;
		String st = sent.optString("status");
		if (!"Received".equals(st) && !"Already Received".equals(st)) return true;
		JSONObject state = r.optJSONObject("state");
		return state != null && "Rejected".equals(state.optString("state"));
	}

	// Only what Annabelle reads, checked the way she checks it, so a mistake shows here and not an hour later.
	private static JSONObject clean(JSONObject g) throws IOException {
		JSONObject r = new JSONObject();
		r.put("area", g.optString("area", "").trim());
		String time = g.optString("time", "").trim().replace('T', ' ');
		if (!time.matches("20\\d\\d-\\d\\d-\\d\\d \\d\\d:\\d\\d")) throw new IOException("when was the round? (" + time + ")");
		r.put("time", time);
		String note = g.optString("note", "").trim();
		r.put("note", note.length() > 1000 ? note.substring(0, 1000) : note);
		JSONArray given = g.optJSONArray("entries"), entries = new JSONArray();
		for (int i = 0; given != null && i < given.length(); i++) {
			JSONObject e = given.optJSONObject(i);
			if (e == null) continue;
			String target = e.optString("target", "").trim(), name = e.optString("name", "").trim();
			if (target.isEmpty()) throw new IOException("an entry with no tree");
			JSONObject out = new JSONObject().put("target", target).put("name", name);
			if (e.has("litres") && !e.isNull("litres")) {
				double l = e.optDouble("litres", Double.NaN);
				if (Double.isNaN(l) || l <= 0 || l > 100000) throw new IOException(name + ": how many litres?");
				out.put("litres", l);
			}
			JSONArray ins = e.optJSONArray("inputs"), outIns = new JSONArray();
			for (int j = 0; ins != null && j < ins.length() && j < 12; j++) {
				JSONObject x = ins.optJSONObject(j);
				if (x == null || x.optString("inputId").isEmpty()) continue;
				double amount = x.optDouble("amount", Double.NaN);
				if (Double.isNaN(amount) || amount <= 0) throw new IOException(name + ": how much " + x.optString("name") + "?");
				if (!Arrays.asList(UNITS).contains(x.optString("unit"))) throw new IOException(name + ": the unit is g, kg, ml or L");
				outIns.put(new JSONObject().put("inputId", x.optString("inputId")).put("name", x.optString("name")).put("amount", amount).put("unit", x.optString("unit")));
			}
			if (outIns.length() > 0) out.put("inputs", outIns);
			if (!out.has("litres") && !out.has("inputs")) continue;  // a tree that was skipped
			String en = e.optString("note", "").trim();
			if (!en.isEmpty()) out.put("note", en.length() > 1000 ? en.substring(0, 1000) : en);
			entries.put(out);
		}
		if (entries.length() == 0) throw new IOException("nothing to save: no tree has litres or fertilizer");
		if (entries.length() > MAX_ENTRIES) throw new IOException("at most " + MAX_ENTRIES + " trees in a round");
		r.put("entries", entries);
		return r;
	}

	public static synchronized String packetId(String id) throws IOException {
		JSONObject r = read(id);
		String packetId = r.optString("packetId", "");
		if (packetId.isEmpty()) {
			packetId = java.util.UUID.randomUUID().toString();
			r.put("packetId", packetId);
			write(dir(id), r);
		}
		return packetId;
	}

	public static synchronized void markSent(String id, String receiver, JSONObject reply) throws IOException {
		JSONObject r = read(id);
		JSONObject sent = new JSONObject();
		sent.put("at", FieldCaptures.format("yyyy-MM-dd HH:mm:ss z"));
		sent.put("receiver", receiver);
		sent.put("status", reply.optString("Status"));
		if (reply.has("Reason")) sent.put("reason", reply.optString("Reason"));
		r.put("sent", sent);
		r.remove("state");
		write(dir(id), r);
	}

	// What Annabelle says about the packet now (GET /fieldpacket/<id>).
	public static synchronized void markState(String id, JSONObject reply) throws IOException {
		JSONObject r = read(id);
		JSONObject state = new JSONObject().put("checkedAt", FieldCaptures.format("yyyy-MM-dd HH:mm:ss z")).put("state", reply.optString("State"));
		if (reply.has("Reason")) state.put("reason", reply.optString("Reason"));
		if (reply.has("Result")) state.put("result", reply.optString("Result"));
		r.put("state", state);
		write(dir(id), r);
	}

	public static synchronized void delete(String id) throws IOException {
		File d = dir(id);
		if (d == null) throw new IOException("no round " + id);
		JSONObject r = read(id);
		JSONObject state = r.optJSONObject("state");
		boolean applied = state != null && "Ingested".equals(state.optString("state"));
		if (!editable(r) && !applied) throw new IOException("Annabelle has this round and hasn't applied it yet - wait for it");
		// kept, not erased, like Annabelle's deletes
		File gone = new File(ROOT, "deleted");
		gone.mkdirs();
		Files.move(d.toPath(), new File(gone, d.getName()).toPath(), StandardCopyOption.REPLACE_EXISTING);
	}

	// data.json for the packet
	public static JSONObject packetData(JSONObject r) {
		JSONObject d = new JSONObject(r.toString());
		d.remove("sent");
		d.remove("state");
		d.remove("packetId");
		return d;
	}

	public static JSONObject read(String id) throws IOException {
		File dir = dir(id);
		if (dir == null) throw new IOException("no round " + id);
		return new JSONObject(new String(Files.readAllBytes(new File(dir, ROUND_FILE).toPath()), StandardCharsets.UTF_8));
	}

	// Every round, newest first.
	public static List<JSONObject> all() {
		List<JSONObject> list = new ArrayList<JSONObject>();
		File[] dirs = ROOT.listFiles(f -> f.isDirectory() && new File(f, ROUND_FILE).isFile());
		if (dirs == null) return list;
		Arrays.sort(dirs, (a, b) -> b.getName().compareTo(a.getName()));
		for (File d : dirs) {
			try {
				list.add(read(d.getName()));
			} catch (Exception e) {
				// half-written - skipped
			}
		}
		return list;
	}

	public static File dir(String id) {
		if (id == null || !id.matches(NAME_PATTERN) || id.startsWith(".")) return null;
		File d = new File(ROOT, id);
		return new File(d, ROUND_FILE).isFile() ? d : null;
	}

	public static synchronized void cacheSubjects(String json) throws IOException {
		ROOT.mkdirs();
		File tmp = new File(ROOT, "subjects.json.tmp");
		Files.write(tmp.toPath(), json.getBytes(StandardCharsets.UTF_8));
		Files.move(tmp.toPath(), SUBJECTS_CACHE.toPath(), StandardCopyOption.REPLACE_EXISTING);
	}

	public static String cachedSubjects() throws IOException {
		return SUBJECTS_CACHE.isFile() ? new String(Files.readAllBytes(SUBJECTS_CACHE.toPath()), StandardCharsets.UTF_8) : null;
	}

	private static void write(File dir, JSONObject r) throws IOException {
		File tmp = new File(dir, ROUND_FILE + ".tmp");
		Files.write(tmp.toPath(), r.toString(2).getBytes(StandardCharsets.UTF_8));
		Files.move(tmp.toPath(), new File(dir, ROUND_FILE).toPath(), StandardCopyOption.REPLACE_EXISTING);
	}
}
