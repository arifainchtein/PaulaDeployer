package com.digitalstables.pauladeployer.forms;

import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;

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
import com.digitalstables.pauladeployer.utils.Utils;

// Paula's clock (2026-11-27), shown in the header next to the Pi's and on the Test Soil Sensor screen. The codes
// Paula gives (GetCommandCode, sent with each field packet to Annabelle) are made from it, so it has to be right.
//   action=get                                  -> {"paulaMillis","paulaText","piMillis","piNtp","source"}
//   action=set&source=pi|phone&phoneMillis=..   -> Paula's RTC from the Pi's clock, or from the phone's (for a Pi
//                                                  that is offline and not NTP-synced), then the same as get
// Paula's time is read from GetTime: utcTime= (Paula.ino v18, rtcUtcEpoch - the clock GetCommandCode's codes
// come from), else codeTime=, which is a real UTC epoch too (2026-11-27: reading it as Melbourne wall-clock time
// put Paula 11 h behind while her codes matched the authenticator).
public class PaulaClockProcessingHandler extends ProcessingFormHandler{

	private static final Logger logger = LogManager.getLogger("PaulaClockProcessingHandler");
	private static final int TIMEOUT_MILLISECONDS = 12000;

	public PaulaClockProcessingHandler(HttpServletRequest req, HttpServletResponse res, ServletContext servletContext) throws ServletException{
		super(req, res, servletContext);
	}

	public JSONObject process(){
		try{
			if("set".equals(request.getParameter("action"))){
				boolean phone = "phone".equals(request.getParameter("source"));
				long when = phone ? Long.parseLong(request.getParameter("phoneMillis")) : System.currentTimeMillis();
				String problem = PaulaRadio.get().setClockTo(when);
				if(problem != null) return error(problem);
				logger.info("Paula's clock set from the " + (phone ? "phone" : "Pi"));
			}
			return generateFormResponseObject(Constants.PROCESSING_FORM_RESULT_STATUS_SUCCESS, "", paulaClock().toString());
		}catch(Exception e){
			return error(e.getMessage());
		}
	}

	public static JSONObject paulaClock() throws Exception{
		long piMillis = System.currentTimeMillis();
		String reply = PaulaRadio.get().command("GetTime", TIMEOUT_MILLISECONDS);
		if(reply == null) throw new Exception("Paula did not answer - is it plugged in?");
		long utcTime = -1, codeTime = -1;
		for(String line : reply.split("\n")){
			String t = line.trim();
			try{
				if(t.startsWith("utcTime=")) utcTime = Long.parseLong(t.substring("utcTime=".length()).trim());
				if(t.startsWith("codeTime=")) codeTime = Long.parseLong(t.substring("codeTime=".length()).trim());
			}catch(NumberFormatException e){
				// a line cut by LoRa debug output; the other one may still be there
			}
		}
		long epoch = utcTime >= 0 ? utcTime : codeTime;
		if(epoch < 0) throw new Exception("Paula's GetTime has no time line (needs Paula.ino version 16 or later)");
		ZonedDateTime local = Instant.ofEpochSecond(epoch).atZone(ZoneId.of(Constants.DEVICE_TIME_ZONE));
		JSONObject c = new JSONObject();
		c.put("paulaMillis", epoch * 1000L);
		c.put("paulaText", local.format(DateTimeFormatter.ofPattern("EEE d MMM HH:mm:ss")));
		c.put("piMillis", piMillis);
		c.put("source", utcTime >= 0 ? "utcTime" : "codeTime");
		Boolean ntp = Utils.isNtpSynchronized();
		if(ntp != null) c.put("piNtp", ntp.booleanValue());
		return c;
	}

	private JSONObject error(String why){
		return generateFormResponseObject(Constants.PROCESSING_FORM_RESULT_STATUS_ERROR, "", why == null ? "error" : why);
	}
}
