package com.digitalstables.pauladeployer.forms;

import java.util.Base64;

import javax.servlet.ServletContext;
import javax.servlet.ServletException;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;

import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;
import org.json.JSONObject;

import com.digitalstables.pauladeployer.flash.PaulaRadio;
import com.digitalstables.pauladeployer.servlet.ProcessingFormHandler;
import com.digitalstables.pauladeployer.utils.Constants;
import com.digitalstables.pauladeployer.utils.FieldPacketSender;
import com.digitalstables.pauladeployer.utils.SoilVisits;
import com.digitalstables.pauladeployer.utils.Utils;

// "Test Soil Sensor" (2026-11-27): a 7-in-1 RS485 soil probe through a Clipsall RS485 board on Paula's own
// terminals (TX pin 18, RX pin 33, DE on SCL), read by Paula.ino v17's ReadSoil. Plus the visit: the good
// readings, phone photos and a note for one plant, kept on the Pi (SoilVisits).
//   action=read&address=2 -> ReadSoil#2 -> {"soilOk","addr","moist","temp","ph","ec","n","p","k","salt","raw",
//                            "result","tries","echo","sent","echoes","bad","noReply","good","line"}
//   action=find&from=1&to=24 -> FindSoil#1#24 -> {"found":"10" (comma separated, empty = none),"echoes","garbled"}
//   action=clock          -> GetTime -> {"paulaMillis","paulaText","piMillis","piNtp"} Paula's clock as real time
//   action=setClock&source=pi|phone&phoneMillis=.. -> Paula's RTC from the Pi's or the phone's clock, then clock
//   action=stop           -> StopSoil (pins 18/33 back to the flow sensors; sent when leaving the screen)
//   action=plants         -> ["Meyer lemon", ...] plant names used so far
//   action=save&visit={plant, note, readings, probeAddress, clientTime} -> {"id"}
//   action=photo&id=..&jpeg=<base64>&takenAt=.. -> {"file"}  (one photo per request, shrunk by the page)
//   action=send&id=..&receiver=http://annabelle-teleonome.local:8095/fieldpacket -> {"status","packetId","receiver","kb"}
//                         the visit as a SoilVisit field packet to a Teleonome's Field Packet Receiver
// Goes through PaulaRadio like ClipsalUart, so it always talks to Paula and keeps the port open.
public class SoilTestProcessingHandler extends ProcessingFormHandler{

	private static final Logger logger = LogManager.getLogger("SoilTestProcessingHandler");
	// First read opens the port (Paula resets, 3 s boot wait); ReadSoil itself takes at most ~1.2 s (3 tries).
	private static final int TIMEOUT_MILLISECONDS = 12000;
	// FindSoil asks 24 addresses at ~220 ms each (~5 s), plus the 3 s boot wait if the port was closed
	private static final int FIND_TIMEOUT_MILLISECONDS = 20000;

	public SoilTestProcessingHandler(HttpServletRequest req, HttpServletResponse res, ServletContext servletContext) throws ServletException{
		super(req, res, servletContext);
	}

	public JSONObject process(){
		try{
			String action = request.getParameter("action");
			if("stop".equals(action)){
				String reply = PaulaRadio.get().command("StopSoil", TIMEOUT_MILLISECONDS);
				if(reply == null || !reply.contains("Ok-StopSoil")){
					return error(reply == null ? "Paula did not answer." : reply);
				}
				return ok("{}");
			}
			if("plants".equals(action)){
				return ok(SoilVisits.plants().toString());
			}
			if("save".equals(action)){
				String id = SoilVisits.create(new JSONObject(request.getParameter("visit")));
				logger.info("Soil visit saved: " + id);
				return ok(new JSONObject().put("id", id).toString());
			}
			if("photo".equals(action)){
				byte[] jpeg = Base64.getDecoder().decode(request.getParameter("jpeg"));
				String file = SoilVisits.addPhoto(request.getParameter("id"), jpeg, request.getParameter("takenAt"));
				logger.info("Soil visit " + request.getParameter("id") + ": " + file + ", " + jpeg.length / 1024 + " KB");
				return ok(new JSONObject().put("file", file).toString());
			}

			if("clock".equals(action)){
				return ok(paulaClock().toString());
			}
			if("setClock".equals(action)){
				// source=phone: the phone's clock (phoneMillis), for an offline Pi; otherwise the Pi's
				long when = "phone".equals(request.getParameter("source")) ? Long.parseLong(request.getParameter("phoneMillis")) : System.currentTimeMillis();
				String problem = PaulaRadio.get().setClockTo(when);
				if(problem != null) return error(problem);
				return ok(paulaClock().toString());
			}
			if("find".equals(action)){
				int from = Integer.parseInt(request.getParameter("from")), to = Integer.parseInt(request.getParameter("to"));
				String reply = PaulaRadio.get().command("FindSoil#" + from + "#" + to, FIND_TIMEOUT_MILLISECONDS);
				if(reply == null) return error("Paula did not answer - is it plugged in?");
				if(!reply.contains("Ok-FindSoil")){
					return error(reply.contains("Command Not Found") ? "Paula's firmware doesn't know FindSoil - flash Paula.ino version 18 or later." : reply);
				}
				JSONObject data = new JSONObject();
				for(String line : reply.split("\n")){
					if(!line.startsWith("found=")) continue;
					for(String pair : line.trim().split(" ")){
						int eq = pair.indexOf('=');
						if(eq > 0) data.put(pair.substring(0, eq), pair.substring(eq + 1));
					}
				}
				return ok(data.toString());
			}
			if("send".equals(action)){
				return send(request.getParameter("id"), request.getParameter("receiver"));
			}

			int address = 2;
			try{
				address = Integer.parseInt(request.getParameter("address"));
			}catch(Exception e){
				// default 2, the probe's factory address
			}
			if(address < 1 || address > 247) return error("Probe address must be 1-247.");
			String reply = PaulaRadio.get().command("ReadSoil#" + address, TIMEOUT_MILLISECONDS);
			if(reply == null){
				return error("Paula did not answer - is it plugged in?");
			}
			if(!reply.contains("Ok-ReadSoil")){
				return error(reply.contains("Command Not Found") ? "Paula's firmware doesn't know ReadSoil - flash Paula.ino version 17 or later." : reply);
			}
			JSONObject data = new JSONObject();
			data.put("raw", reply);
			for(String line : reply.split("\n")){
				// only the reading line - Paula also prints LoRa debug in between
				if(!line.startsWith("soilOk=")) continue;
				data.put("line", line.trim());
				for(String pair : line.trim().split(" ")){
					int eq = pair.indexOf('=');
					if(eq <= 0) continue;
					String key = pair.substring(0, eq), value = pair.substring(eq + 1);
					if("raw".equals(key)){
						data.put("raw", value);  // the 8 registers, "r0,..,r7"
						continue;
					}
					try{
						data.put(key, Double.parseDouble(value));
					}catch(NumberFormatException e){
						data.put(key, value);
					}
				}
			}
			if(!data.has("soilOk")) return error("Paula answered without a reading line: " + reply);
			logger.info("ReadSoil: " + data.optString("line"));
			return ok(data.toString());
		}catch(Exception e){
			logger.warn(Utils.getStringException(e));
			return generateFormResponseObject(Constants.PROCESSING_FORM_RESULT_STATUS_ERROR, e.getMessage(), e.getMessage() == null ? Utils.getStringException(e) : e.getMessage());
		}
	}

	// Sends a saved visit to a Teleonome's Field Packet Receiver (FieldPacketSender). The TOTP code is Paula's
	// GetCommandCode, asked for right before sending: codes last 30 s, so a visit saved in the orchard and sent
	// later still goes with a fresh one.
	private JSONObject send(String id, String receiver) throws Exception{
		if(SoilVisits.dir(id) == null) return error("No visit " + id);
		if(receiver == null || !receiver.matches("https?://[A-Za-z0-9.:_-]+(/[A-Za-z0-9._/-]*)?")) receiver = FieldPacketSender.DEFAULT_RECEIVER;
		String reply = PaulaRadio.get().command("GetCommandCode", TIMEOUT_MILLISECONDS);
		String code = null;
		if(reply != null){
			for(String line : reply.split("\n")){
				if(line.trim().matches("[0-9]{6}")) code = line.trim();
			}
		}
		if(code == null){
			return error(reply == null ? "Paula did not answer GetCommandCode - is it plugged in?"
					: reply.contains("Command Not Found") ? "Paula's firmware doesn't answer GetCommandCode - flash Paula.ino version 17 or later."
					: "No code from Paula's GetCommandCode (needs Paula.ino version 17): " + reply);
		}
		String packetId = SoilVisits.packetId(id);
		byte[] packet = FieldPacketSender.buildSoilVisitPacket(SoilVisits.read(id), SoilVisits.dir(id), packetId);
		JSONObject answer;
		try{
			answer = FieldPacketSender.post(receiver, packet, code);
		}catch(java.io.IOException e){
			return error("Could not reach " + receiver + ": " + e.getMessage() + ". The visit is kept here; send it again when the receiver is reachable.");
		}
		SoilVisits.markSent(id, receiver, answer);
		logger.info("Soil visit " + id + " (" + packet.length / 1024 + " KB) sent to " + receiver + ": " + answer);
		String status = answer.optString("Status");
		if(!"Received".equals(status) && !"Already Received".equals(status)){
			return error(status + (answer.has("Reason") ? ": " + answer.optString("Reason") : "") + " (HTTP " + answer.optInt("httpStatus") + ")");
		}
		return ok(new JSONObject().put("status", status).put("packetId", packetId).put("receiver", receiver).put("kb", packet.length / 1024).toString());
	}

	// Paula's clock as real UTC, from GetTime's codeTime= line (v16+): the RTC holds Melbourne wall-clock time and
	// codeTime is that wall-clock time read as if it were UTC, so it is turned back into a real instant here.
	// {"paulaMillis", "paulaText", "piMillis", "piNtp"}; the page compares paulaMillis with the phone's clock too.
	private JSONObject paulaClock() throws Exception{
		long piMillis = System.currentTimeMillis();
		String reply = PaulaRadio.get().command("GetTime", TIMEOUT_MILLISECONDS);
		if(reply == null) throw new Exception("Paula did not answer GetTime - is it plugged in?");
		long codeTime = -1;
		for(String line : reply.split("\\n")){
			if(line.trim().startsWith("codeTime=")) codeTime = Long.parseLong(line.trim().substring("codeTime=".length()).trim());
		}
		if(codeTime < 0) throw new Exception("Paula's GetTime has no codeTime (needs Paula.ino version 16 or later): " + reply);
		java.time.ZonedDateTime local = java.time.LocalDateTime.ofEpochSecond(codeTime, 0, java.time.ZoneOffset.UTC)
				.atZone(java.time.ZoneId.of(Constants.DEVICE_TIME_ZONE));
		JSONObject c = new JSONObject();
		c.put("paulaMillis", local.toInstant().toEpochMilli());
		c.put("paulaText", local.format(java.time.format.DateTimeFormatter.ofPattern("EEE d MMM HH:mm:ss")));
		c.put("piMillis", piMillis);
		Boolean ntp = Utils.isNtpSynchronized();
		if(ntp != null) c.put("piNtp", ntp.booleanValue());
		return c;
	}

	private JSONObject ok(String data){
		return generateFormResponseObject(Constants.PROCESSING_FORM_RESULT_STATUS_SUCCESS, "", data);
	}

	private JSONObject error(String data){
		return generateFormResponseObject(Constants.PROCESSING_FORM_RESULT_STATUS_ERROR, "", data);
	}
}
