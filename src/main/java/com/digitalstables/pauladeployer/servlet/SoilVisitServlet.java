package com.digitalstables.pauladeployer.servlet;

import java.io.File;
import java.io.IOException;
import java.io.PrintWriter;
import java.nio.file.Files;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.servlet.http.HttpServlet;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;

import org.json.JSONArray;
import org.json.JSONObject;

import com.digitalstables.pauladeployer.utils.SoilVisits;

// Soil test visits (SoilVisits, 2026-11-27):
//   GET /soiltests/              -> every visit, by plant, newest first
//   GET /soiltests/<id>/         -> one visit: readings, note, photos
//   GET /soiltests/<id>/<file>   -> visit.json or a photo
public class SoilVisitServlet extends HttpServlet {

	private static final long serialVersionUID = 1L;
	private static final String[][] VALUES = {
		{"moist", "Moisture %", "1"}, {"temp", "Soil °C", "1"}, {"ph", "pH", "1"}, {"ec", "EC uS/cm", "0"},
		{"n", "N mg/kg", "0"}, {"p", "P mg/kg", "0"}, {"k", "K mg/kg", "0"}, {"salt", "Salt", "0"}};
	private static final String STYLE = "<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
			+ "<style>body{font-family:sans-serif;margin:16px;color:#212529}h2{margin-top:24px;font-size:18px}"
			+ "table{border-collapse:collapse;font-size:14px;margin:8px 0}td,th{border:1px solid #dee2e6;padding:4px 6px;text-align:right}"
			+ "th:first-child,td:first-child{text-align:left}.v{border:1px solid #dee2e6;border-radius:8px;padding:10px;margin:10px 0}"
			+ ".m{color:#6c757d;font-size:13px}.ph img{width:96px;height:96px;object-fit:cover;border-radius:6px;margin:0 6px 6px 0}"
			+ ".big img{max-width:100%;border-radius:8px;margin:6px 0}.note{white-space:pre-wrap}"
			+ "@media(prefers-color-scheme:dark){body{background:#1e1e1e;color:#e9ecef}td,th,.v{border-color:#495057}a{color:#74c0fc}}</style>";

	public void doGet(HttpServletRequest req, HttpServletResponse res) throws IOException {
		String path = req.getPathInfo();
		if (path == null) {
			res.sendRedirect(req.getRequestURI() + "/");
			return;
		}
		if (path.equals("/")) {
			listPage(res);
			return;
		}
		String[] parts = path.substring(1).split("/");
		if (parts.length == 1 && !path.endsWith("/")) {
			res.sendRedirect(req.getRequestURI() + "/");
			return;
		}
		if (parts.length == 1) {
			visitPage(parts[0], res);
			return;
		}
		File f = parts.length == 2 ? SoilVisits.file(parts[0], parts[1]) : null;
		if (f == null) {
			res.sendError(HttpServletResponse.SC_NOT_FOUND);
			return;
		}
		res.setContentType(f.getName().endsWith(".jpg") ? "image/jpeg" : "application/json; charset=utf-8");
		res.setContentLengthLong(f.length());
		Files.copy(f.toPath(), res.getOutputStream());
	}

	private void listPage(HttpServletResponse res) throws IOException {
		res.setContentType("text/html; charset=utf-8");
		PrintWriter out = res.getWriter();
		out.println("<!doctype html><html><head>" + STYLE + "<title>Soil Visits</title></head><body><h1>Soil Visits</h1>"
				+ "<p><a href=\"/\">Back to Paula Deployer</a></p>");
		List<JSONObject> visits = SoilVisits.all();
		if (visits.isEmpty()) out.println("<p>No visits yet.</p>");
		Map<String, StringBuilder> byPlant = new LinkedHashMap<String, StringBuilder>();
		for (JSONObject v : visits) {
			StringBuilder sb = byPlant.computeIfAbsent(v.optString("plant"), k -> new StringBuilder());
			String id = v.optString("id");
			sb.append("<div class=\"v\"><a href=\"").append(esc(id)).append("/\"><strong>").append(esc(v.optString("savedAt")))
					.append("</strong></a> <span class=\"m\">").append(v.getJSONArray("readings").length()).append(" readings, ")
					.append(v.getJSONArray("photos").length()).append(" photos</span>");
			JSONObject last = lastReading(v);
			if (last != null) sb.append("<div class=\"m\">").append(summary(last)).append("</div>");
			sb.append("<div class=\"m\">").append(sentText(v)).append("</div>");
			if (!v.optString("note").isEmpty()) sb.append("<div class=\"note\">").append(esc(v.optString("note"))).append("</div>");
			sb.append(thumbs(v)).append("</div>");
		}
		for (Map.Entry<String, StringBuilder> e : byPlant.entrySet()) {
			out.println("<h2>" + esc(e.getKey()) + "</h2>" + e.getValue());
		}
		out.println("</body></html>");
	}

	private void visitPage(String id, HttpServletResponse res) throws IOException {
		if (SoilVisits.dir(id) == null) {
			res.sendError(HttpServletResponse.SC_NOT_FOUND);
			return;
		}
		JSONObject v = SoilVisits.read(id);
		res.setContentType("text/html; charset=utf-8");
		PrintWriter out = res.getWriter();
		out.println("<!doctype html><html><head>" + STYLE + "<title>" + esc(v.optString("plant")) + "</title></head><body>"
				+ "<p><a href=\"../\">All visits</a> &middot; <a href=\"visit.json\">visit.json</a></p>"
				+ "<h1>" + esc(v.optString("plant")) + "</h1><p class=\"m\">" + esc(v.optString("savedAt"))
				+ ", probe address " + v.optInt("probeAddress") + "</p>");
		out.println("<p class=\"m\">" + sentText(v) + "</p>");
		if (!v.optString("note").isEmpty()) out.println("<p class=\"note\">" + esc(v.optString("note")) + "</p>");
		JSONArray readings = v.getJSONArray("readings");
		if (readings.length() > 0) {
			out.print("<table><tr><th>Time</th>");
			for (String[] c : VALUES) out.print("<th>" + c[1] + "</th>");
			out.println("</tr>");
			for (int i = 0; i < readings.length(); i++) {
				JSONObject r = readings.getJSONObject(i);
				String t = r.optString("time");
				out.print("<tr><td>" + esc(t.length() >= 19 ? t.substring(11, 19) + " UTC" : t) + "</td>");
				for (String[] c : VALUES) out.print("<td>" + num(r, c[0], Integer.parseInt(c[2])) + "</td>");
				out.println("</tr>");
			}
			out.println("</table>");
		}
		JSONArray photos = v.getJSONArray("photos");
		out.println("<div class=\"big\">");
		for (int i = 0; i < photos.length(); i++) {
			String f = photos.getJSONObject(i).optString("file");
			out.println("<a href=\"" + esc(f) + "\"><img src=\"" + esc(f) + "\"></a>");
		}
		out.println("</div></body></html>");
	}

	private static String sentText(JSONObject v) {
		JSONObject sent = v.optJSONObject("sent");
		if (sent == null) return "Not sent to a Teleonome yet";
		return "Sent " + esc(sent.optString("at")) + " to " + esc(sent.optString("receiver")) + ": " + esc(sent.optString("status"))
				+ (sent.has("reason") ? " (" + esc(sent.optString("reason")) + ")" : "");
	}

	private static JSONObject lastReading(JSONObject v) {
		JSONArray r = v.getJSONArray("readings");
		return r.length() == 0 ? null : r.getJSONObject(r.length() - 1);
	}

	private static String summary(JSONObject r) {
		StringBuilder sb = new StringBuilder();
		for (String[] c : VALUES) sb.append(c[1]).append(" ").append(num(r, c[0], Integer.parseInt(c[2]))).append(" &middot; ");
		return sb.substring(0, sb.length() - " &middot; ".length());
	}

	private static String thumbs(JSONObject v) {
		JSONArray photos = v.getJSONArray("photos");
		if (photos.length() == 0) return "";
		StringBuilder sb = new StringBuilder("<div class=\"ph\">");
		for (int i = 0; i < photos.length(); i++) {
			String href = esc(v.optString("id")) + "/" + esc(photos.getJSONObject(i).optString("file"));
			sb.append("<a href=\"").append(href).append("\"><img loading=\"lazy\" src=\"").append(href).append("\"></a>");
		}
		return sb.append("</div>").toString();
	}

	private static String num(JSONObject r, String key, int decimals) {
		if (!r.has(key)) return "&ndash;";
		return String.format("%." + decimals + "f", r.optDouble(key));
	}

	private static String esc(String s) {
		return s == null ? "" : s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
	}
}
