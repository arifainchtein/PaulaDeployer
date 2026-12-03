package com.digitalstables.pauladeployer.forms;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

import javax.servlet.ServletContext;
import javax.servlet.ServletException;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;

import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;
import org.json.JSONArray;
import org.json.JSONObject;

import com.digitalstables.pauladeployer.flash.PaulaRadio;
import com.digitalstables.pauladeployer.servlet.ProcessingFormHandler;
import com.digitalstables.pauladeployer.utils.CareRounds;
import com.digitalstables.pauladeployer.utils.Constants;
import com.digitalstables.pauladeployer.utils.FieldPacketSender;
import com.digitalstables.pauladeployer.utils.Utils;

// Care Round (2026-12-04, page /careround/ - CareRoundServlet): water and feed many trees of one area, send them to
// Annabelle as one CareRound field packet with Paula's code (GetCommandCode), applied in one Async Cycle.
//   action=subjects[&receiver=]   -> Annabelle's subjects.json {"Areas","Subjects","Inputs"} + "cached": false; out of
//                                    her range, the last one kept on the Pi with "cached": true, "cachedAt"
//   action=list                   -> [round.json, ...] newest first
//   action=get&id=                -> round.json
//   action=save&round={..}[&id=]  -> {"id"}          a new round, or a changed one Annabelle hasn't taken
//   action=send&id=[&receiver=]   -> {"status","packetId","receiver"}
//   action=state&id=[&receiver=]  -> {"state": Inbox|Ingested|Rejected|Unknown, "reason"?, "result"?}
//   action=delete&id=             -> {}              moved to careround/deleted/
public class CareRoundProcessingHandler extends ProcessingFormHandler{

	private static final Logger logger = LogManager.getLogger("CareRoundProcessingHandler");
	private static final int TIMEOUT_MILLISECONDS = 12000;
	private static final String RECEIVER_PATTERN = "https?://[A-Za-z0-9.:_-]+(/[A-Za-z0-9._/-]*)?";

	public CareRoundProcessingHandler(HttpServletRequest req, HttpServletResponse res, ServletContext servletContext) throws ServletException{
		super(req, res, servletContext);
	}

	public JSONObject process(){
		try{
			String action = request.getParameter("action");
			String id = request.getParameter("id");
			if("subjects".equals(action)) return subjects();
			if("list".equals(action)) return ok(new JSONArray(CareRounds.all()).toString());
			if("get".equals(action)) return ok(CareRounds.read(id).toString());
			if("save".equals(action)){
				String saved = CareRounds.save(id, new JSONObject(request.getParameter("round")));
				logger.info("Care round saved: " + saved);
				return ok(new JSONObject().put("id", saved).toString());
			}
			if("send".equals(action)) return send(id);
			if("state".equals(action)) return state(id);
			if("delete".equals(action)){
				CareRounds.delete(id);
				return ok("{}");
			}
			return error("Unknown action " + action);
		}catch(Exception e){
			logger.warn(Utils.getStringException(e));
			return error(e.getMessage() == null ? e.toString() : e.getMessage());
		}
	}

	private String receiver(){
		String r = request.getParameter("receiver");
		return r == null || !r.matches(RECEIVER_PATTERN) ? FieldPacketSender.DEFAULT_RECEIVER : r;
	}

	// Fetched by the Pi (phones often can't resolve .local names) and kept, so a round can be made out of range.
	private JSONObject subjects() throws IOException{
		String url = receiver().replaceAll("/fieldpacket/?$", "") + "/fieldrecords/subjects.json";
		String why;
		try{
			HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
			c.setConnectTimeout(6000);
			c.setReadTimeout(8000);
			if(c.getResponseCode() == 200){
				try(InputStream in = c.getInputStream()){
					String body = new String(org.apache.commons.io.IOUtils.toByteArray(in), StandardCharsets.UTF_8);
					JSONObject d = new JSONObject(body);
					CareRounds.cacheSubjects(body);
					return ok(d.put("cached", false).toString());
				}
			}
			why = "Annabelle answered " + c.getResponseCode();
		}catch(Exception e){
			why = "Annabelle is out of reach (" + e.getMessage() + ")";
		}
		String cached = CareRounds.cachedSubjects();
		if(cached == null) return error(why + ", and the Pi has no list of trees from before. Ask again where Paula is on Annabelle's WiFi.");
		java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm");
		f.setTimeZone(java.util.TimeZone.getTimeZone(Constants.DEVICE_TIME_ZONE));
		return ok(new JSONObject(cached).put("cached", true).put("cachedAt", f.format(new java.util.Date(CareRounds.SUBJECTS_CACHE.lastModified())))
				.put("why", why).toString());
	}

	// Paula's code is asked for right before sending (codes last 30 s; Annabelle's ESP32 takes them up to 15 min old).
	private JSONObject send(String id) throws Exception{
		if(CareRounds.dir(id) == null) return error("No round " + id);
		JSONObject round = CareRounds.read(id);
		if(!CareRounds.editable(round)) return ok(new JSONObject().put("status", "Already Received").put("packetId", round.optString("packetId")).put("receiver", receiver()).toString());
		String receiver = receiver();
		String reply = PaulaRadio.get().command("GetCommandCode", TIMEOUT_MILLISECONDS);
		String code = null;
		if(reply != null){
			for(String line : reply.split("\n")){
				if(line.trim().matches("[0-9]{6}")) code = line.trim();
			}
		}
		if(code == null){
			return error(reply == null ? "Paula did not answer GetCommandCode - is it plugged in? The round is kept; send it later."
					: "No code from Paula's GetCommandCode (needs Paula.ino version 17): " + reply);
		}
		String packetId = CareRounds.packetId(id);
		byte[] packet = FieldPacketSender.buildCareRoundPacket(CareRounds.read(id), packetId);
		JSONObject answer;
		try{
			answer = FieldPacketSender.post(receiver, packet, code);
		}catch(IOException e){
			return error("Could not reach Annabelle (" + e.getMessage() + "). The round is kept on the Pi - send it when Paula is on Annabelle's WiFi.");
		}
		CareRounds.markSent(id, receiver, answer);
		logger.info("Care round " + id + " sent to " + receiver + ": " + answer);
		String status = answer.optString("Status");
		if(!"Received".equals(status) && !"Already Received".equals(status)){
			return error(status + (answer.has("Reason") ? ": " + answer.optString("Reason") : "") + " (HTTP " + answer.optInt("httpStatus") + ")");
		}
		return ok(new JSONObject().put("status", status).put("packetId", packetId).put("receiver", receiver).toString());
	}

	private JSONObject state(String id) throws Exception{
		JSONObject round = CareRounds.read(id);
		String packetId = round.optString("packetId");
		if(packetId.isEmpty() || round.optJSONObject("sent") == null) return ok(new JSONObject().put("state", "Not sent").toString());
		JSONObject answer;
		try{
			answer = FieldPacketSender.state(receiver(), packetId);
		}catch(IOException e){
			return error("Could not ask Annabelle: " + e.getMessage());
		}
		CareRounds.markState(id, answer);
		JSONObject out = new JSONObject().put("state", answer.optString("State"));
		if(answer.has("Reason")) out.put("reason", answer.optString("Reason"));
		if(answer.has("Result")) out.put("result", answer.optString("Result"));
		return ok(out.toString());
	}

	private JSONObject ok(String data){
		return generateFormResponseObject(Constants.PROCESSING_FORM_RESULT_STATUS_SUCCESS, "", data);
	}

	private JSONObject error(String data){
		return generateFormResponseObject(Constants.PROCESSING_FORM_RESULT_STATUS_ERROR, "", data);
	}
}
