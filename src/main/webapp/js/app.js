var pollTimer = null;
var lastHeaderVersion = '';
var lastHeaderIpsHtml = '';
// Header clock: Pi time minus phone time, so the clock ticks locally between header refreshes
// and shows the PI's time (what Set Time sends), not the phone's.
var piClockOffsetMillis = null, piTimeZone = 'Australia/Melbourne', piNtpSynchronized = null;

$(function(){
	loadHeaderInfo();
	loadQueue();
	setInterval(renderHeaderTime, 1000);
	readPaulaClock();
	setInterval(function(){ readPaulaClock(); }, 60000);
	// Set Paula Time: from the Pi when its clock is NTP-synced, otherwise from this phone (set by the phone
	// network, so right even when the Pi is offline)
	$('#paula-time-btn').on('click', function(){ setPaulaClock(piNtpSynchronized === true ? 'pi' : 'phone'); });

	// Sets the Pi's clock from the internet (NTP, falling back to an HTTP Date header).
	$('#internet-time-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Getting time...');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SyncInternetTime"},
			success: function(raw){
				var result = JSON.parse(raw);
				btn.prop('disabled', false).text('Set Pi Time');
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					updatePiClock(data);
					alert('Pi time set from the internet (' + data.method + ').');
				}else{
					alert(result[DATA_KEY]);
				}
			},
			error: function(){
				btn.prop('disabled', false).text('Set Pi Time');
				alert('Request failed.');
			}
		});
	});

	// Sets the plugged-in device's RTC to the Pi's time (devices' zone, daylight saving included).
	$('#set-time-btn').on('click', function(){
		var question = 'Set the device clock to ' + formatPiTime() + '?';
		if(piNtpSynchronized === false){
			question = 'The Pi clock has NOT been synced from the internet - it may be wrong. Press Set Pi Time first if you can.\n\n' + question;
		}
		if(!confirm(question)) return;
		var btn = $(this);
		btn.prop('disabled', true).text('Setting...');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SetDeviceTime"},
			success: function(raw){
				var result = JSON.parse(raw);
				btn.prop('disabled', false).text('Set Device Time');
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					alert((data.ok ? 'Device time set: ' : 'Sent, but the device did not answer Ok-SetTime: ') + data.command + '\n\n' + data.response);
				}else{
					alert('Could not set the time: ' + result[DATA_KEY]);
				}
			},
			error: function(){
				btn.prop('disabled', false).text('Set Device Time');
				alert('Request failed.');
			}
		});
	});

	// "Send Identity Packet" - resends the device's own product definition unchanged, which makes
	// it send a DeviceIdentity packet over LoRa after its next VitalSigns (see
	// SendIdentityPacketProcessingHandler).
	$('#send-identity-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Sending...');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SendIdentityPacket"},
			success: function(raw){
				var result = JSON.parse(raw);
				btn.prop('disabled', false).text('Send Identity Packet');
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					if(data.immediate){
						alert(data.ok ? 'Identity packet sent now over LoRa.\n\n' + data.response
							: 'The device could not send it:\n\n' + data.response);
					}else if(data.ok){
						alert('This firmware cannot send it immediately (needs Daffodil v54+), so it was queued for ' + (data.name || 'the device') + ' (' + (data.firmware || 'no firmware label') + ').\n\n'
							+ 'The device sends it right after its next Vital Signs - within about 10 minutes while it stays awake.');
					}else{
						alert('The device did not answer Ok-SetProductDefinition:\n\n' + data.response);
					}
				}else{
					alert('Could not send: ' + result[DATA_KEY]);
				}
			},
			error: function(){
				btn.prop('disabled', false).text('Send Identity Packet');
				alert('Request failed.');
			}
		});
	});

	// Version/date moved behind an (i) button instead of always showing in the header (2026-09-05).
	$('#info-btn').on('click', function(){
		$('#info-ips').html(lastHeaderIpsHtml || 'No wlan interfaces found');
		$('#info-body').text(lastHeaderVersion || 'Unknown');
		loadWifi({});
		bootstrap.Modal.getOrCreateInstance(document.getElementById('info-modal')).show();
	});

	// Wi-Fi panel: pin wlan1 to one saved network, or back to Automatic (WifiNetworkProcessingHandler).
	$('#info-wifi').on('click', '.pd-wifi-select-btn', function(){
		var ssid = $(this).data('ssid');
		if(!confirm('Switch Paula to ' + ssid + '? If your phone reaches Paula over Wi-Fi other than Paula\'s own hotspot, this page may lose Paula for a moment.')) return;
		loadWifi({action: 'select', id: $(this).data('id')}, true);
	});
	$('#info-wifi').on('click', '.pd-wifi-auto-btn', function(){
		loadWifi({action: 'auto'}, true);
	});

	// Clean shutdown for the field - a low-battery Pi with no monitor/keyboard nearby should be
	// powered off cleanly rather than just having its power cut, to avoid corrupting the SD card.
	$('#shutdown-btn').on('click', function(){
		if(!confirm('Shut down this Pi now? PaulaDeployer will be unreachable until it is powered back on.')) return;
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "Shutdown"},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					alert('Shutting down - this Pi will power off in a few seconds.');
				}else{
					alert('Could not shut down: ' + result[DATA_KEY]);
				}
			},
			error: function(){
				alert('Request failed - the Pi may already be shutting down.');
			}
		});
	});

	// Restart Tomcat - needed after every WAR redeploy (jSerialComm can only load once per JVM, so the
	// serial port is dead until the process restarts). The server schedules the restart 2s out, then
	// we poll until it answers again and reload the page.
	$('#restart-tomcat-btn').on('click', function(){
		if(!confirm('Restart Tomcat now? PaulaDeployer will be unavailable for about 30 seconds.')) return;
		var btn = $(this);
		btn.prop('disabled', true);
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "RestartTomcat"},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					$('#tile-grid').html('<div class="pd-empty-message">Restarting Tomcat - the page will reload when it is back...</div>');
					waitForTomcatThenReload(Date.now());
				}else{
					btn.prop('disabled', false);
					alert('Could not restart Tomcat: ' + result[DATA_KEY]);
				}
			},
			error: function(){
				btn.prop('disabled', false);
				alert('Request failed - Tomcat may already be restarting.');
			}
		});
	});

	// Reconnect Wi-Fi (2026-11-03) - see ReconnectWifiProcessingHandler. wlan1 down and up, the way boot
	// does it; the phone is normally on Paula's own hotspot (wlan0), which stays up. Then WifiNetwork
	// status is polled every 5 s for up to 2.5 min to say whether it came back.
	$('#reconnect-wifi-btn').on('click', function(){
		if(!confirm('Reconnect Paula to the house Wi-Fi (wlan1)? Paula\'s own hotspot stays on. Takes up to 2 minutes.')) return;
		var btn = $(this).prop('disabled', true).addClass('pd-spinning');
		var status = $('#reconnect-wifi-status').text('Reconnecting...');
		function finish(text){ btn.prop('disabled', false).removeClass('pd-spinning'); status.text(text); setTimeout(function(){ status.text(''); }, 15000); }
		$.ajax({
			type: "POST", url: "PaulaDeployerServlet", data: {formName: "ReconnectWifi"},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] !== STATUS_SUCCESS){ finish(''); alert('Could not reconnect: ' + result[DATA_KEY]); return; }
				var started = Date.now();
				(function poll(){
					// give ifdown time to happen first, so an old "connected" isn't taken as success
					setTimeout(function(){
						$.ajax({
							type: "POST", url: "PaulaDeployerServlet", data: {formName: "WifiNetwork"}, timeout: 10000,
							success: function(raw2){
								var r = JSON.parse(raw2), d = r[STATUS_KEY] === STATUS_SUCCESS ? JSON.parse(r[DATA_KEY]) : null;
								if(d && d.connected && Date.now() - started > 15000){ finish('Connected to ' + d.ssid); loadHeaderInfo(); return; }
								if(Date.now() - started > 150000){ finish('Still not connected'); alert('wlan1 did not reconnect. Check the USB WiFi dongle is plugged in and the network is in range; if it still fails, reboot Paula. (Log: journalctl -t paula-wifi)'); return; }
								poll();
							},
							error: function(){ if(Date.now() - started > 150000){ finish('No answer'); return; } poll(); }
						});
					}, 5000);
				})();
			},
			error: function(){ finish(''); alert('Request failed.'); }
		});
	});

	function waitForTomcatThenReload(startedAt){
		// give it time to actually go down before the first probe, so we don't hit the old process
		setTimeout(function probe(){
			$.ajax({
				type: "POST",
				url: "PaulaDeployerServlet",
				data: {formName: "GetHeaderInfo"},
				timeout: 4000,
				success: function(){ location.reload(); },
				error: function(){
					if(Date.now() - startedAt > 180000){
						alert('Tomcat has not come back after 3 minutes - check the Pi.');
						$('#restart-tomcat-btn').prop('disabled', false);
						return;
					}
					setTimeout(probe, 3000);
				}
			});
		}, 8000);
	}

	// Only shown once wlan1 (the factory-network client) has a real IP - see loadHeaderInfo.
	$('#confirm-upgrades-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Confirming...');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "ConfirmUpgrades"},
			success: function(raw){
				var result = JSON.parse(raw);
				btn.prop('disabled', false).text('Confirm');
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					var message = 'Confirmed ' + data.confirmedCount + ' device(s) with the factory server.';
					if(data.errors && data.errors.length > 0){
						message += '\n\nCould not confirm:\n' + data.errors.join('\n');
					}
					alert(message);
					loadQueue(); // a just-confirmed tile becomes eligible for the Remove button
				}else{
					alert('Could not confirm upgrades: ' + result[DATA_KEY]);
				}
			},
			error: function(){
				btn.prop('disabled', false).text('Confirm');
				alert('Request failed - is this Pi connected to the factory network?');
			}
		});
	});

	// "Remove" - to the left of Confirm. Deletes the manifest+zip for every already-confirmed
	// (reported) successful deploy package, which also makes its tile disappear from the queue.
	// Purely local file cleanup, no network needed - independent of wlan1/Confirm's visibility.
	$('#remove-confirmed-btn').on('click', function(){
		if(!confirm('Remove all confirmed deploy packages from this Paula? This deletes their files here and cannot be undone.')) return;
		var btn = $(this);
		btn.prop('disabled', true).text('Removing...');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "RemoveConfirmed"},
			success: function(raw){
				var result = JSON.parse(raw);
				btn.prop('disabled', false).text('Remove');
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					alert('Removed ' + data.removedCount + ' confirmed device(s).');
					loadQueue();
				}else{
					alert('Could not remove: ' + result[DATA_KEY]);
				}
			},
			error: function(){
				btn.prop('disabled', false).text('Remove');
				alert('Request failed.');
			}
		});
	});

	$('#inspect-btn').on('click', function(){
		$('#inspect-body').html('<div class="pd-empty-message">Talking to Paula and the device...</div>');
		var modalEl = document.getElementById('inspect-modal');
		var modal = bootstrap.Modal.getOrCreateInstance(modalEl);
		modal.show();
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "Inspect"},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					renderInspect(JSON.parse(result[DATA_KEY]));
				}else{
					$('#inspect-body').html('<div class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</div>');
				}
			},
			error: function(){
				$('#inspect-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
			}
		});
	});

	// "Stream 2 Chat" - see StreamToChatProcessingHandler. The stream runs on the Pi, so closing
	// the window (or the phone locking) doesn't stop it; reopening shows its current state.
	$('#stream-chat-btn').on('click', function(){
		loadStreamChatParticipants();
		refreshStreamChat();
		loadStreamLogs();
		bootstrap.Modal.getOrCreateInstance(document.getElementById('stream-chat-modal')).show();
	});
	$('#stream-chat-refresh-btn').on('click', loadStreamChatParticipants);

	// "Nearby Devices" opens the Signal Map screen (js/signalmap.js, 2026-11-03) - the list with WiFi
	// on/off is part of it. Its Paula's-secret and Paula's-clock tools are handled here.
	$('#nearby-check-secret, #nearby-copy-secret').on('click', function(){
		var copy = this.id === 'nearby-copy-secret';
		if(copy && !confirm('Copy the plugged-in Daffodil\'s secret into Paula?')) return;
		var $b = $(this).prop('disabled', true);
		$('#nearby-secret-status').text(copy ? 'Copying...' : 'Checking...');
		$.ajax({
			type: "POST", url: "PaulaDeployerServlet", data: {formName: "NearbyDevices", action: copy ? 'copySecret' : 'checkSecret'},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] !== STATUS_SUCCESS){
					$('#nearby-secret-status').html('<span class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</span>');
					return;
				}
				var match = JSON.parse(result[DATA_KEY]).match;
				$('#nearby-secret-status').html(match
					? '<span style="color:#2e7d32">&#10003; Paula has the same secret as the plugged-in Daffodil</span>'
					: '<span class="text-danger">&#10007; Paula\'s secret is different - press Copy secret to Paula</span>');
			},
			error: function(){ $('#nearby-secret-status').html('<span class="text-danger">Request failed.</span>'); },
			complete: function(){ $b.prop('disabled', false); }
		});
	});
	$('#nearby-clock').on('click', '#nearby-set-clock', function(){
		var $b = $(this).prop('disabled', true);
		$.ajax({
			type: "POST", url: "PaulaDeployerServlet", data: {formName: "NearbyDevices", action: "setClock"},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] !== STATUS_SUCCESS) alert(result[DATA_KEY]);
				setTimeout(loadSignalMapNearby, 1500);
			},
			error: function(){ alert('Request failed.'); $b.prop('disabled', false); }
		});
	});
	$('#stream-chat-toggle-btn').on('click', function(){
		var action = streamChatRunning ? 'stop' : 'start';
		var params = {formName: "StreamToChat", action: action};
		if(action === 'start'){
			params.target = $('#stream-chat-target').val();
			params.command = $('#stream-chat-command').val();
			if(!params.target){
				alert('Choose a chat to send to.');
				return;
			}
		}
		$('#stream-chat-toggle-btn').prop('disabled', true);
		$.ajax({
			type: "POST", url: "PaulaDeployerServlet", data: params,
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] !== STATUS_SUCCESS) alert(result[DATA_KEY]);
				refreshStreamChat();
				loadStreamLogs();
			},
			error: function(){ alert('Request failed.'); },
			complete: function(){ $('#stream-chat-toggle-btn').prop('disabled', false); }
		});
	});
	$('#stream-chat-logs').on('click', '.stream-log-delete', function(){
		var name = $(this).data('name');
		if(!confirm('Delete ' + name + '?')) return;
		$.ajax({
			type: "POST", url: "PaulaDeployerServlet", data: {formName: "StreamToChat", action: "deleteLog", name: name},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] !== STATUS_SUCCESS) alert(result[DATA_KEY]);
				loadStreamLogs();
			}
		});
	});
	$('#stream-chat-modal').on('hidden.bs.modal', function(){
		if(streamChatTimer){ clearInterval(streamChatTimer); streamChatTimer = null; }
	});
	$('#stream-chat-modal').on('shown.bs.modal', function(){
		if(!streamChatTimer) streamChatTimer = setInterval(refreshStreamChat, 1500);
	});

	// "Send Command" - operator types anything, editable, nothing pre-sent on open. The shortcut
	// row (common commands) only makes sense here, not for Calibrate CSW's locked-in command.
	$('#send-command-btn').on('click', function(){
		$('#send-command-title').text('Send Command');
		$('#calibrate-csw-reminder').hide();
		$('#i2c-temp-reminder').hide();
		$('#send-command-shortcuts').show();
		sendCommandTo = 'device';
		$('#send-command-text').val('').prop('readonly', false).attr('placeholder', 'e.g. GetSensorData');
		$('#send-command-body').empty();
		bootstrap.Modal.getOrCreateInstance(document.getElementById('send-command-modal')).show();
	});
	$('#send-command-go-btn').on('click', function(){
		var command = $('#send-command-text').val();
		if(!command){
			alert('Enter a command to send.');
			return;
		}
		sendCommand(command, sendCommandTo);
	});

	// The green header "Send Command" (2026-11-11): the same screen, but typed commands go to Paula
	// herself (SendCommand to=paula, over her held port) - green buttons are about Paula, the rest
	// about the device on the bench. No shortcut row: those are device commands.
	$('#paula-command-btn').on('click', function(){
		sendCommandTo = 'paula';
		$('#send-command-title').text('Send Command to Paula');
		$('#calibrate-csw-reminder').hide();
		$('#i2c-temp-reminder').hide();
		$('#send-command-shortcuts').hide();
		$('#send-command-text').val('').prop('readonly', false).attr('placeholder', 'e.g. GetFirmware, Help, ScanI2C');
		$('#send-command-body').empty();
		bootstrap.Modal.getOrCreateInstance(document.getElementById('send-command-modal')).show();
	});

	// Shortcut buttons above the text field - fill the field and send immediately, same as
	// typing the command and hitting Send.
	$(document).on('click', '.pd-shortcut-btn', function(){
		var command = $(this).data('command');
		$('#send-command-text').val(command);
		sendCommand(command);
	});

	// "Calibrate CSW" - fixed command, auto-sent the moment the modal opens, plus a reminder
	// that this only arms calibration (see SendCommandProcessingHandler's comment).
	$('#calibrate-csw-btn').on('click', function(){
		$('#send-command-title').text('Calibrate CSW');
		$('#calibrate-csw-reminder').show();
		$('#i2c-temp-reminder').hide();
		$('#send-command-shortcuts').hide();
		sendCommandTo = 'device';
		$('#send-command-text').val('CalibrateCSWReference').prop('readonly', true);
		$('#send-command-body').html('<div class="pd-empty-message">Talking to the device...</div>');
		bootstrap.Modal.getOrCreateInstance(document.getElementById('send-command-modal')).show();
		sendCommand('CalibrateCSWReference', 'paula');
	});

	// "Test I2C Temp" - fixed command, auto-sent the moment the modal opens, same pattern as
	// Calibrate CSW. One-shot (no LED sequence, no pin-sharing mode switch needed - the SHT3x
	// is on the I2C bus, independent of the flow/ultrasonic tests on pins 18/33).
	$('#test-i2c-temp-btn').on('click', function(){
		$('#send-command-title').text('Test I2C Temp');
		$('#calibrate-csw-reminder').hide();
		$('#i2c-temp-reminder').show();
		$('#send-command-shortcuts').hide();
		sendCommandTo = 'device';
		$('#send-command-text').val('TestI2CTemperatureSensor').prop('readonly', true);
		$('#send-command-body').html('<div class="pd-empty-message">Talking to the device...</div>');
		bootstrap.Modal.getOrCreateInstance(document.getElementById('send-command-modal')).show();
		sendCommand('TestI2CTemperatureSensor', 'paula');
	});

	// Every test button (the yellow toolbar ones) runs on Paula herself, to: 'paula' (2026-11-12):
	// the sensor under test is wired to Paula, who does the testing - not to the target device.
	// (Clipsal buttons already went through PaulaRadio. Exceptions, still to the target: Send Identity
	// Packet, and Test Soil Sensor - an RS485 sensor, read by the device's ReadSoilSensor; Paula.ino has none.)
	// "Test Flow Sensor" - Paula.ino's LED-guided flow test, run on Paula herself (to: 'paula',
	// 2026-11-12 - it used to go to the target device, so with only Paula plugged in it failed with
	// "nothing connected"). Start sends SetTestMode#Flow then CalibrateFlowSensorXStart, which
	// blocks ~25 s on Paula (15s red, 10s green capture) and answers with the pulses counted in the
	// 10 s green window - for a sensor already inline that count is the test. Catching the water is
	// optional: Calculate sends the Stop command with the measured volume for a new qfactor.
	var selectedFlowSensor = '1';
	$(document).on('click', '.flow-sensor-select-btn', function(){
		$('.flow-sensor-select-btn').removeClass('active');
		$(this).addClass('active');
		selectedFlowSensor = $(this).data('sensor').toString();
	});
	$('#test-flow-btn').on('click', function(){
		$('#flow-test-volume-row').hide();
		$('#flow-test-volume').val('');
		$('#flow-test-body').empty();
		$('#flow-test-start-btn').prop('disabled', false).text('Start Test');
		bootstrap.Modal.getOrCreateInstance(document.getElementById('flow-test-modal')).show();
	});
	$('#flow-test-start-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Starting...');
		$('#flow-test-body').html('<div class="pd-empty-message">Talking to the device...</div>');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SendCommand", to: "paula", command: "SetTestMode#Flow"},
			success: function(raw0){
				var r0 = JSON.parse(raw0);
				if(r0[STATUS_KEY] !== STATUS_SUCCESS){
					$('#flow-test-body').html('<div class="text-danger">' + escapeHtml(r0[DATA_KEY]) + '</div>');
					btn.prop('disabled', false).text('Start Test');
					return;
				}
				btn.text('Running - watch Paula\'s LEDs...');
				$('#flow-test-body').html('<div class="pd-empty-message">Running: 15 s red, then 10 s green counting pulses...</div>');
				$.ajax({
					type: "POST",
					url: "PaulaDeployerServlet",
					data: {formName: "SendCommand", to: "paula", timeoutSeconds: 45, command: "CalibrateFlowSensor" + selectedFlowSensor + "Start"},
					success: function(raw){
						var result = JSON.parse(raw);
						if(result[STATUS_KEY] === STATUS_SUCCESS){
							var data = JSON.parse(result[DATA_KEY]);
							$('#flow-test-body').text(data.response);
							$('#flow-test-volume-row').show();
							btn.prop('disabled', false).text('Run Again');
						}else{
							$('#flow-test-body').html('<div class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</div>');
							btn.prop('disabled', false).text('Start Test');
						}
					},
					error: function(){
						$('#flow-test-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
						btn.prop('disabled', false).text('Start Test');
					}
				});
			},
			error: function(){
				$('#flow-test-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
				btn.prop('disabled', false).text('Start Test');
			}
		});
	});
	$('#flow-test-stop-btn').on('click', function(){
		var mL = $('#flow-test-volume').val();
		if(!mL || Number(mL) <= 0){
			alert('Enter the measured volume in mL.');
			return;
		}
		$('#flow-test-body').html('<div class="pd-empty-message">Talking to the device...</div>');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SendCommand", to: "paula", command: "CalibrateFlowSensor" + selectedFlowSensor + "Stop#" + mL},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					$('#flow-test-body').text(data.response);
				}else{
					$('#flow-test-body').html('<div class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</div>');
				}
			},
			error: function(){
				$('#flow-test-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
			}
		});
	});

	// "Test Ultrasonic" - SetTestMode#Ultrasonic switches the device's pin 18 to UART RX, then
	// GetUltrasonicReading is polled here once a second for a live distance display. Closing the
	// modal restores Flow mode (see the modal's own comment in index.html) so a later flow test
	// isn't left broken by pin 18 still being in UART mode.
	var ultrasonicPollTimer = null;
	function pollUltrasonicReading(){
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SendCommand", to: "paula", command: "GetUltrasonicReading"},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					$('#ultrasonic-test-body').text(data.response);
				}else{
					$('#ultrasonic-test-body').html('<div class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</div>');
				}
			},
			error: function(){
				$('#ultrasonic-test-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
			}
		});
	}
	$('#test-ultrasonic-btn').on('click', function(){
		$('#ultrasonic-test-body').empty();
		$('#ultrasonic-test-start-btn').prop('disabled', false).text('Start Test').show();
		bootstrap.Modal.getOrCreateInstance(document.getElementById('ultrasonic-test-modal')).show();
	});
	$('#ultrasonic-test-start-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Starting...');
		$('#ultrasonic-test-body').html('<div class="pd-empty-message">Talking to the device...</div>');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SendCommand", to: "paula", command: "SetTestMode#Ultrasonic"},
			success: function(){
				btn.hide();
				pollUltrasonicReading();
				ultrasonicPollTimer = setInterval(pollUltrasonicReading, 1000);
			},
			error: function(){
				$('#ultrasonic-test-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
				btn.prop('disabled', false).text('Start Test');
			}
		});
	});
	document.getElementById('ultrasonic-test-modal').addEventListener('hidden.bs.modal', function(){
		if(ultrasonicPollTimer){
			clearInterval(ultrasonicPollTimer);
			ultrasonicPollTimer = null;
			$.ajax({type: "POST", url: "PaulaDeployerServlet", data: {formName: "SendCommand", to: "paula", command: "SetTestMode#Flow"}});
		}
	});

	// "Test Tank Pressure" - one-shot, same sensor-select pattern as "Test Flow Sensor" but no
	// Start/Stop workflow needed (no LED sequence, no SetTestMode - the ADS1115 read is
	// independent of the flow/ultrasonic pin-sharing mode switch, gated only by the physical
	// analog/digital jumper, which is what the reminder banner is for).
	var selectedPressureSensor = '1';
	$(document).on('click', '.pressure-sensor-select-btn', function(){
		$('.pressure-sensor-select-btn').removeClass('active');
		$(this).addClass('active');
		selectedPressureSensor = $(this).data('sensor').toString();
	});
	$('#test-pressure-btn').on('click', function(){
		$('#pressure-test-body').empty();
		bootstrap.Modal.getOrCreateInstance(document.getElementById('pressure-test-modal')).show();
	});
	$('#pressure-test-run-btn').on('click', function(){
		$('#pressure-test-body').html('<div class="pd-empty-message">Talking to the device...</div>');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SendCommand", to: "paula", command: "TestTankPressureSensor" + selectedPressureSensor},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					$('#pressure-test-body').text(data.response);
				}else{
					$('#pressure-test-body').html('<div class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</div>');
				}
			},
			error: function(){
				$('#pressure-test-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
			}
		});
	});

	// "Test Soil Sensor" (2026-11-27) - see SoilTestProcessingHandler. Wiring steps for the Clipsall RS485
	// board on Paula's terminals, one ReadSoil per Read Soil press, and the visit (plant, the good readings,
	// phone photos, a note) saved on the Pi. Return sends StopSoil so 18/33 go back to the flow sensors.
	// The old one-shot modal (ReadSoilSensor#<address> to a device on USB, Paula2) is kept behind the
	// screen's "Device on USB instead" link.
	$('#test-soil-btn').on('click', function(){
		$('#main-screen').hide();
		$('#soil-screen').show();
		$('#soil-output').text('');
		$('#soil-hint, #soil-diag, #soil-save-status').text('');
		$('.pd-soil-tiles .pd-clipsal-tile-value').removeClass('pd-clipsal-bad').html('&ndash;');
		$('#soil-read-btn').prop('disabled', false).text('Read Soil');
		resetSoilVisit();
		loadSoilPlants();
		$('#soil-find-status').text('');
		$('#soil-find-btn').prop('disabled', false).text('Find Probe');
		readPaulaClock();
		loadSoilSubjects();
		try{ var a = localStorage.getItem('pdSoilAddress'); if(a) $('#soil-address').val(a); }catch(e){}
		window.scrollTo(0, 0);
	});
	$('#soil-find-btn').on('click', function(){ findSoilProbe(1); });
	$('#soil-for').on('change', soilForChanged);
	$('#soil-for-refresh').on('click', loadSoilSubjects);
	$('#soil-clock-refresh-btn').on('click', function(){ readPaulaClock(); });
	$('#soil-clock-phone-btn').on('click', function(){ setPaulaClock('phone'); });
	$('#soil-clock-pi-btn').on('click', function(){ setPaulaClock('pi'); });
	$('#soil-address').on('change', function(){ rememberSoilAddress($(this).val()); });
	$('#soil-usb-link').on('click', function(e){
		e.preventDefault();
		$('#soil-test-body').empty();
		bootstrap.Modal.getOrCreateInstance(document.getElementById('soil-test-modal')).show();
	});
	$('#soil-read-btn').on('click', function(){
		var btn = $(this);
		var address = parseInt($('#soil-address').val(), 10);
		if(isNaN(address) || address < 1 || address > 247){
			$('#soil-hint').text('Probe address must be a number from 1 to 247.');
			return;
		}
		btn.prop('disabled', true).text('Settling...');
		$('#soil-hint').text('Hold the probe still. Paula\'s LEDs light up one by one in yellow until the reading is steady (up to 90 s), then all go green.');
		$.ajax({
			url: "PaulaDeployerServlet",
			type: "POST",
			data: {formName: "SoilTest", action: "read", address: address, settle: 1},
			timeout: 120000,
			dataType: "json",
			success: function(result){
				btn.prop('disabled', false).text('Read Soil');
				var time = new Date().toLocaleTimeString();
				if(result[STATUS_KEY] != STATUS_SUCCESS){
					$('#soil-hint').text(result[DATA_KEY]);
					appendLogLine('#soil-output', time + '  ' + result[DATA_KEY]);
					return;
				}
				showSoilReading(JSON.parse(result[DATA_KEY]), time);
			},
			error: function(){
				btn.prop('disabled', false).text('Read Soil');
				$('#soil-hint').text('Request failed - is Paula plugged in?');
			}
		});
	});
	$('#soil-photo-input').on('change', function(){
		var files = this.files;
		for(var i = 0; i < files.length; i++) addSoilPhoto(files[i]);
		this.value = '';  // the same photo can be picked again, and the next pick adds to these
	});
	$('#soil-save-btn').on('click', saveSoilVisit);
	$('#soil-send-btn').on('click', function(){
		// the code Paula sends is made from her clock: check it first, so a wrong clock never costs a wrong code
		readPaulaClock(function(offSeconds){
			if(offSeconds === null || Math.abs(offSeconds) > SOIL_CLOCK_MAX_OFF_SECONDS){
				$('#soil-send-status').text(offSeconds === null ? 'Could not read Paula\'s clock - not sent.'
					: 'Not sent: Paula\'s clock is ' + soilClockDiffText(offSeconds) + '. Annabelle would refuse the code. Press "Set from this phone" above, then Send again.');
				return;
			}
			if(soilVisit.savedId) sendSoilVisit(soilVisit.savedId);
			else saveSoilVisit(sendSoilVisit);  // not saved yet: save it (and its photos), then send
		});
	});
	$('#soil-receiver').on('change', function(){
		try{ localStorage.setItem('pdSoilReceiver', $.trim($(this).val())); }catch(e){}
	});
	$('#soil-copy-reading-btn').on('click', function(){
		if(lastSoilReadingText) copyTextToClipboard(lastSoilReadingText, $(this));
	});
	$('#soil-copy-btn').on('click', function(){
		copyTextToClipboard($('#soil-output').text(), $(this));
	});
	$('#soil-return-btn').on('click', function(){
		if(soilVisit.readings.length + soilVisit.photos.length > 0 && !soilVisit.savedId
				&& !window.confirm('This visit is not saved. Leave anyway?')) return;
		$.ajax({url: "PaulaDeployerServlet", type: "POST", data: {formName: "SoilTest", action: "stop"}, dataType: "json"});
		$('#soil-screen').hide();
		$('#main-screen').show();
	});
	$('#soil-test-run-btn').on('click', function(){
		var address = parseInt($('#soil-test-address').val(), 10);
		if(isNaN(address) || address < 0 || address > 247){
			$('#soil-test-body').html('<div class="text-danger">Sensor address must be a number from 0 to 247.</div>');
			return;
		}
		$('#soil-test-body').html('<div class="pd-empty-message">Talking to the device...</div>');
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "SendCommand", command: "ReadSoilSensor#" + address},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					var data = JSON.parse(result[DATA_KEY]);
					$('#soil-test-body').text(data.response);
				}else{
					$('#soil-test-body').html('<div class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</div>');
				}
			},
			error: function(){
				$('#soil-test-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
			}
		});
	});

	// Copy the command response text (the "black area") to the clipboard, so an operator can
	// paste it into email/Slack. navigator.clipboard needs a secure context, and this app is
	// served over plain HTTP, so fall back to a hidden-textarea + execCommand('copy') - and if
	// that ALSO fails (common and silent on mobile browsers), fall back one more level to a
	// prompt() the operator can manually select-all + copy from, rather than lying that it worked.
	$('#copy-command-response-btn').on('click', function(){
		copyTextToClipboard($('#send-command-body').text(), $(this));
	});

	// Same for the flash terminal (black screen) - the full esptool/deploy log.
	$('#copy-terminal-btn').on('click', function(){
		copyTextToClipboard($('#terminal-output').text(), $(this));
	});

	$(document).on('click', '.pd-tile', function(){
		if($(this).data('status') === 'Running') return; // already in progress, ignore taps
		var manifestFile = $(this).data('manifest');
		var deviceName = $(this).find('.pd-tile-name').text();
		var definitionLabel = $(this).find('.pd-tile-definition').text();
		startDeploy(manifestFile, deviceName, definitionLabel);
	});

	// 2026-10-30: Cancel a running deployment - see CancelDeployProcessingHandler
	$(document).on('click', '#cancel-deploy-btn, .pd-tile-cancel', function(e){
		e.stopPropagation();
		var btn = $(this);
		var name = btn.data('name') || $('#terminal-title').text();
		if(!confirm('Cancel the deployment for ' + name + '? It is marked Failed; you can then retry or remove it. A flash already writing finishes by itself - check the device with Inspect afterwards.')) return;
		btn.prop('disabled', true);
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "CancelDeploy", attemptId: btn.data('attempt')},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] !== STATUS_SUCCESS) alert('Could not cancel: ' + result[DATA_KEY]);
				if(btn.hasClass('pd-tile-cancel')) loadQueue();
			},
			error: function(){
				btn.prop('disabled', false);
				alert('Request failed.');
			}
		});
	});

	$(document).on('click', '.pd-tile-remove:not(.pd-tile-cancel)', function(){
		var btn = $(this);
		if(!confirm('Remove the failed deployment for ' + btn.data('name') + ' from this Paula? This deletes its files here - send the deploy package again from the factory webapp to retry.')) return;
		btn.prop('disabled', true);
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "RemoveDeployPackage", manifestFile: btn.data('manifest')},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] === STATUS_SUCCESS){
					loadQueue();
				}else{
					btn.prop('disabled', false);
					alert('Could not remove: ' + result[DATA_KEY]);
				}
			},
			error: function(){
				btn.prop('disabled', false);
				alert('Request failed.');
			}
		});
	});

	// "Lora Sniffer" - see LoraSnifferProcessingHandler. Polls once a second while the screen is open.
	$('#lora-sniffer-btn').on('click', function(){
		$('#main-screen').hide();
		$('#sniffer-screen').show();
		$('#sniffer-output').text('');
		snifferSequence = 0;
		snifferCount = 0;
		snifferSummary = {};
		renderSnifferSummary();
		$('#sniffer-capture').text('');
		setSniffing(true, true);
	});
	$('#sniffer-toggle-btn').on('click', function(){
		setSniffing(!snifferTimer, false);
	});
	$('#sniffer-copy-btn').on('click', function(){
		copyTextToClipboard($('#sniffer-output').text() + '\n' + snifferSummaryText(), $(this));
	});
	$('#sniffer-return-btn').on('click', function(){
		setSniffing(false, true);  // ends the capture file, paused or not
		$('#sniffer-screen').hide();
		$('#main-screen').show();
	});

	// "Clipsal Uart" (2026-11-07) - see ClipsalUartProcessingHandler. Wiring steps for a
	// ClipsallJunctionBoxWaterTrough board on Paula's terminals, then one ReadClipsal per Read Data
	// press (ultrasonic on pin 18 + DS18B20 on pin 33). Return sends StopClipsal so 18/33 go back
	// to the flow sensors.
	$('#clipsal-uart-btn').on('click', function(){
		$('#main-screen').hide();
		$('#clipsal-screen').show();
		$('#clipsal-output').text('');
		$('#clipsal-distance, #clipsal-temp').removeClass('pd-clipsal-bad').html('&ndash;');
		$('#clipsal-hint').text('');
		$('#clipsal-read-btn').prop('disabled', false).text('Read Data');
		window.scrollTo(0, 0);
	});
	$('#clipsal-read-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Reading...');
		$.ajax({
			url: "PaulaDeployerServlet",
			type: "POST",
			data: {formName: "ClipsalUart", action: "read"},
			dataType: "json",
			success: function(result){
				btn.prop('disabled', false).text('Read Data');
				var time = new Date().toLocaleTimeString();
				if(result[STATUS_KEY] != STATUS_SUCCESS){
					$('#clipsal-hint').text(result[DATA_KEY]);
					appendClipsalLog(time + '  ' + result[DATA_KEY]);
					return;
				}
				showClipsalReading(JSON.parse(result[DATA_KEY]), time);
			},
			error: function(){
				btn.prop('disabled', false).text('Read Data');
				$('#clipsal-hint').text('Request failed - is Paula plugged in?');
			}
		});
	});
	$('#clipsal-copy-btn').on('click', function(){
		copyTextToClipboard($('#clipsal-output').text(), $(this));
	});
	$('#clipsal-return-btn').on('click', function(){
		$.ajax({url: "PaulaDeployerServlet", type: "POST", data: {formName: "ClipsalUart", action: "stop"}, dataType: "json"});
		$('#clipsal-screen').hide();
		$('#main-screen').show();
	});

	// "Clipsal 2US" (2026-11-07) - ClipsalUartProcessingHandler action=read2us: two DYP-A02s on a
	// ClipsallJunctionBoxWaterTrough_2US board, left Grove on pin 18, right Grove on pin 33.
	$('#clipsal-2us-btn').on('click', function(){
		$('#main-screen').hide();
		$('#clipsal2us-screen').show();
		$('#clipsal2us-output').text('');
		$('#clipsal2us-distance1, #clipsal2us-distance2').removeClass('pd-clipsal-bad').html('&ndash;');
		$('#clipsal2us-hint').text('');
		$('#clipsal2us-read-btn').prop('disabled', false).text('Read Data');
		window.scrollTo(0, 0);
	});
	$('#clipsal2us-read-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Reading...');
		$.ajax({
			url: "PaulaDeployerServlet",
			type: "POST",
			data: {formName: "ClipsalUart", action: "read2us"},
			dataType: "json",
			success: function(result){
				btn.prop('disabled', false).text('Read Data');
				var time = new Date().toLocaleTimeString();
				if(result[STATUS_KEY] != STATUS_SUCCESS){
					$('#clipsal2us-hint').text(result[DATA_KEY]);
					appendLogLine('#clipsal2us-output', time + '  ' + result[DATA_KEY]);
					return;
				}
				showClipsal2USReading(JSON.parse(result[DATA_KEY]), time);
			},
			error: function(){
				btn.prop('disabled', false).text('Read Data');
				$('#clipsal2us-hint').text('Request failed - is Paula plugged in?');
			}
		});
	});
	$('#clipsal2us-copy-btn').on('click', function(){
		copyTextToClipboard($('#clipsal2us-output').text(), $(this));
	});
	$('#clipsal2us-return-btn').on('click', function(){
		$.ajax({url: "PaulaDeployerServlet", type: "POST", data: {formName: "ClipsalUart", action: "stop"}, dataType: "json"});
		$('#clipsal2us-screen').hide();
		$('#main-screen').show();
	});

	// "Clipsal Voltage Monitor" (2026-11-07) - ClipsalUartProcessingHandler action=readvm. The shunt
	// value and NTC beta typed on the screen are kept in this phone's browser (localStorage).
	$('#clipsal-vm-btn').on('click', function(){
		$('#main-screen').hide();
		$('#clipsalvm-screen').show();
		$('#clipsalvm-output').text('');
		$('#clipsalvm-voltage, #clipsalvm-current, #clipsalvm-temp').removeClass('pd-clipsal-bad').html('&ndash;');
		$('#clipsalvm-hint, #clipsalvm-detail').text('');
		$('#clipsalvm-read-btn').prop('disabled', false).text('Read Data');
		try{
			var shunt = localStorage.getItem('clipsalvm-shunt'), beta = localStorage.getItem('clipsalvm-beta');
			if(shunt !== null) $('#clipsalvm-shunt').val(shunt);
			if(beta !== null) $('#clipsalvm-beta').val(beta);
		}catch(e){}
		window.scrollTo(0, 0);
	});
	// the two shunts the board's spec names: 75 mV / 500 A = 0.15 mOhm (caravan), 75 mV / 100 A = 0.75 mOhm
	$('.clipsalvm-preset-btn').on('click', function(){
		$('#clipsalvm-shunt').val($(this).data('mohm')).trigger('change');
	});
	$('#clipsalvm-shunt, #clipsalvm-beta').on('change', function(){
		try{ localStorage.setItem(this.id, $(this).val()); }catch(e){}
	});
	$('#clipsalvm-read-btn').on('click', function(){
		var btn = $(this);
		btn.prop('disabled', true).text('Reading...');
		$.ajax({
			url: "PaulaDeployerServlet",
			type: "POST",
			data: {formName: "ClipsalUart", action: "readvm"},
			dataType: "json",
			success: function(result){
				btn.prop('disabled', false).text('Read Data');
				var time = new Date().toLocaleTimeString();
				if(result[STATUS_KEY] != STATUS_SUCCESS){
					$('#clipsalvm-hint').text(result[DATA_KEY]);
					appendLogLine('#clipsalvm-output', time + '  ' + result[DATA_KEY]);
					return;
				}
				showVoltageMonitorReading(JSON.parse(result[DATA_KEY]), time);
			},
			error: function(){
				btn.prop('disabled', false).text('Read Data');
				$('#clipsalvm-hint').text('Request failed - is Paula plugged in?');
			}
		});
	});
	$('#clipsalvm-copy-btn').on('click', function(){
		copyTextToClipboard($('#clipsalvm-output').text(), $(this));
	});
	$('#clipsalvm-return-btn').on('click', function(){
		$('#clipsalvm-screen').hide();
		$('#main-screen').show();
	});

	$('#return-btn').on('click', function(){
		stopPolling();
		$('#terminal-screen').hide();
		$('#main-screen').show();
		loadQueue();
	});
});

var STATUS_KEY = "Status", STATUS_SUCCESS = "Success", DATA_KEY = "Data";

function loadHeaderInfo(){
	$.ajax({
		type: "POST",
		url: "PaulaDeployerServlet",
		data: {formName: "GetHeaderInfo"},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS) return;
			var data = JSON.parse(result[DATA_KEY]);
			var html = '';
			if(data.interfaces.length === 0){
				html = '<span class="pd-ip-line">No wlan interfaces found</span>';
			}
			var hasWlan1 = false;
			$.each(data.interfaces, function(i, iface){
				html += '<span class="pd-ip-line"><span class="pd-ip-iface">' + escapeHtml(iface.interface) + '</span>' + escapeHtml(iface.ip) + '</span>';
				if(iface.interface === 'wlan1') hasWlan1 = true;
			});
			lastHeaderIpsHtml = html;  // shown in the (i) popup
			updatePiClock(data);
			lastHeaderVersion = 'Version ' + data.version;
			// Confirm only makes sense once this Paula can actually reach the factory NUC - wlan1
			// is the factory-network client interface (wlan0 is the phone-facing field hotspot),
			// see Constants.FACTORY_BASE_URL / provision-pi.sh's field WiFi design.
			$('#confirm-upgrades-btn').toggle(hasWlan1);
		}
	});
}

// Fills the (i) popup's Wi-Fi panel. After a button, refreshes every 5 s for 45 s: joining a network,
// the DHCP renew and the tunnel switch (factory-tunnel.timer, every 15 s) take a while to show.
var wifiRefreshTimer = null;
function loadWifi(params, followUp){
	if(followUp){
		clearInterval(wifiRefreshTimer);
		var refreshes = 0;
		wifiRefreshTimer = setInterval(function(){
			if(++refreshes > 9 || !$('#info-modal').hasClass('show')){ clearInterval(wifiRefreshTimer); return; }
			loadWifi({});
		}, 5000);
	}
	$.ajax({
		type: "POST",
		url: "PaulaDeployerServlet",
		data: $.extend({formName: "WifiNetwork"}, params),
		timeout: 10000,
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS){
				$('#info-wifi').html('<span class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</span>');
				return;
			}
			renderWifi(JSON.parse(result[DATA_KEY]));
		},
		error: function(){
			$('#info-wifi').html('<span class="text-muted">Wi-Fi: no answer (Paula may be switching networks)</span>');
		}
	});
}

function renderWifi(data){
	var html = '<div class="pd-wifi-line"><span class="pd-ip-iface">Wi-Fi</span>';
	if(data.connected){
		html += escapeHtml(data.ssid);
		if(data.rssi !== undefined) html += ' <span class="pd-wifi-signal">' + data.rssi + ' dBm (' + wifiSignalWord(data.rssi) + ')</span>';
	}else{
		html += '<span class="text-muted">not connected (' + escapeHtml(data.state) + ')</span>';
	}
	html += '</div>';
	html += '<div class="pd-wifi-line"><span class="pd-ip-iface">Tunnel</span>'
		+ (data.tunnelUp ? 'Factory tunnel up (chat goes home through WireGuard)' : 'off (on the home Wi-Fi, chat goes straight to FACTORY2)') + '</div>';
	html += '<div class="pd-wifi-line"><span class="pd-ip-iface">Mode</span>'
		+ (data.selectedNetworkId < 0 ? 'Automatic' : 'pinned to one network') + '</div>';
	html += '<div class="pd-wifi-buttons">';
	$.each(data.networks, function(i, n){
		var pinned = data.selectedNetworkId === n.id;
		html += '<button type="button" class="btn btn-sm ' + (pinned ? 'btn-success' : 'btn-outline-success') + ' pd-wifi-select-btn" data-id="' + n.id + '" data-ssid="' + escapeHtml(n.ssid) + '">Use ' + escapeHtml(n.ssid) + '</button>';
	});
	html += '<button type="button" class="btn btn-sm ' + (data.selectedNetworkId < 0 ? 'btn-success' : 'btn-outline-success') + ' pd-wifi-auto-btn">Automatic</button>';
	html += '</div>';
	if(data.message) html += '<div class="pd-wifi-message">' + escapeHtml(data.message) + '</div>';
	$('#info-wifi').html(html);
}

function wifiSignalWord(rssi){
	if(rssi >= -60) return 'good';
	if(rssi >= -70) return 'fair';
	if(rssi >= -80) return 'weak';
	return 'very weak';
}

function updatePiClock(data){
	if(data.piTimeMillis === undefined) return;
	piClockOffsetMillis = data.piTimeMillis - Date.now();
	if(data.timeZone) piTimeZone = data.timeZone;
	piNtpSynchronized = (data.ntpSynchronized === undefined) ? null : data.ntpSynchronized;
	renderHeaderTime();
}

function formatPiTime(){
	if(piClockOffsetMillis === null) return '';
	// e.g. "07/10/26 12:58:31 AEDT" - short enough to keep the header on one line on a 360px phone
	return new Date(Date.now() + piClockOffsetMillis).toLocaleString('en-AU', {
		timeZone: piTimeZone, day: '2-digit', month: '2-digit', year: '2-digit',
		hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short'
	}).replace(',', '');
}

function formatClock(offsetMillis){
	return new Date(Date.now() + offsetMillis).toLocaleString('en-AU', {
		timeZone: piTimeZone, day: '2-digit', month: '2-digit', year: '2-digit',
		hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short'
	}).replace(',', '');
}

function renderHeaderTime(){
	if(piClockOffsetMillis !== null){
		var label = 'Pi ' + formatPiTime();
		if(piNtpSynchronized === false) label += ' (not synced)';
		$('#header-time').text(label).toggleClass('pd-time-unsynced', piNtpSynchronized === false);
	}
	if(paulaClockOffsetMillis !== null){
		var off = paulaClockOffsetMillis / 1000;
		var bad = Math.abs(off) > SOIL_CLOCK_MAX_OFF_SECONDS;
		$('#header-paula-time').text('Paula ' + formatClock(paulaClockOffsetMillis) + (bad ? ' (' + soilClockDiffText(off) + ')' : ''))
			.toggleClass('pd-time-off', bad);
	}
}

function loadQueue(){
	$('#tile-grid').html('<div class="pd-empty-message">Loading deploy queue...</div>');
	$.ajax({
		type: "POST",
		url: "PaulaDeployerServlet",
		data: {formName: "GetDeployQueue"},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS){
				$('#tile-grid').html('<div class="pd-empty-message">Could not load deploy queue.</div>');
				return;
			}
			renderQueue(JSON.parse(result[DATA_KEY]).queue);
		},
		error: function(){
			$('#tile-grid').html('<div class="pd-empty-message">Could not load deploy queue.</div>');
		}
	});
}

function renderQueue(queue){
	if(queue.length === 0){
		$('#tile-grid').html('<div class="pd-empty-message">No deploy packages waiting - use "Send Deploy Package" on the factory webapp.</div>');
		$('#remove-confirmed-btn').hide();
		return;
	}
	var html = '';
	var hasConfirmed = false;
	$.each(queue, function(i, tile){
		var statusClass = 'pd-tile-pending', badge = '';
		if(tile.tileStatus === 'Running'){ statusClass = 'pd-tile-running'; badge = 'In progress...'; }
		else if(tile.tileStatus === 'Success'){ statusClass = 'pd-tile-success'; badge = 'Updated ' + formatShortDate(tile.completedOn); }
		else if(tile.tileStatus === 'Failed'){ statusClass = 'pd-tile-failed'; badge = 'Failed - tap to retry'; }
		if(tile.tileStatus === 'Success' && tile.reported) hasConfirmed = true;

		html += '<div class="pd-tile-wrap">';
		html += '<button type="button" class="pd-tile ' + statusClass + '" data-manifest="' + escapeHtml(tile.manifestFile) + '" data-status="' + tile.tileStatus + '">';
		html += '<span class="pd-tile-name">' + escapeHtml(tile.productName) + '</span>';
		html += '<span class="pd-tile-definition">' + (tile.newDeployment ? 'New: ' : '') + escapeHtml(tile.productDefinitionLabel) + '</span>';
		if(tile.newDeployment && tile.serialNumber) html += '<span class="pd-tile-serial">SN ' + escapeHtml(tile.serialNumber) + '</span>';
		if(badge) html += '<span class="pd-tile-status-badge">' + badge + '</span>';
		html += '</button>';
		// Failed tiles get their own remove "x" - the footer Remove only clears confirmed successes
		if(tile.tileStatus === 'Failed'){
			html += '<button type="button" class="pd-tile-remove" title="Remove this failed deployment" data-manifest="' + escapeHtml(tile.manifestFile) + '" data-name="' + escapeHtml(tile.productName) + '">&times;</button>';
		}
		// 2026-10-30: a Running tile can be cancelled (it used to be stuck for good if Paula restarted)
		if(tile.tileStatus === 'Running' && tile.lastAttemptId){
			html += '<button type="button" class="pd-tile-remove pd-tile-cancel" title="Cancel this deployment" data-attempt="' + tile.lastAttemptId + '" data-name="' + escapeHtml(tile.productName) + '">&times;</button>';
		}
		html += '</div>';
	});
	$('#tile-grid').html(html);
	$('#remove-confirmed-btn').toggle(hasConfirmed);
}

function startDeploy(manifestFile, deviceName, definitionLabel){
	$('#main-screen').hide();
	$('#terminal-screen').show();
	$('#terminal-title').text(deviceName + ' — ' + definitionLabel);
	$('#terminal-output').text('Starting...\n');
	$('#return-btn').hide();
	$('#terminal-status-line').remove();

	$.ajax({
		type: "POST",
		url: "PaulaDeployerServlet",
		data: {formName: "StartDeploy", manifestFile: manifestFile},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS){
				$('#terminal-output').text('Could not start: ' + result[DATA_KEY]);
				$('#return-btn').show();
				return;
			}
			pollStatus(JSON.parse(result[DATA_KEY]).attemptId);
		},
		error: function(){
			$('#terminal-output').text('Request failed.');
			$('#return-btn').show();
		}
	});
}

function pollStatus(attemptId){
	$('#cancel-deploy-btn').data('attempt', attemptId).prop('disabled', false).show();
	pollTimer = setInterval(function(){
		$.ajax({
			type: "POST",
			url: "PaulaDeployerServlet",
			data: {formName: "GetDeployStatus", attemptId: attemptId},
			success: function(raw){
				var result = JSON.parse(raw);
				if(result[STATUS_KEY] !== STATUS_SUCCESS) return;
				var data = JSON.parse(result[DATA_KEY]);

				var el = document.getElementById('terminal-output');
				var wasScrolledToBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
				el.textContent = data.terminallog;
				if(wasScrolledToBottom) el.scrollTop = el.scrollHeight;

				if(data.status !== 'Running'){
					stopPolling();
					$('#cancel-deploy-btn').hide();
					showCompletionBanner(data.status);
					$('#return-btn').show();
				}
			}
		});
	}, 1000);
}

function stopPolling(){
	if(pollTimer){ clearInterval(pollTimer); pollTimer = null; }
}

function showCompletionBanner(status){
	var cls = status === 'Success' ? 'pd-terminal-status-success' : 'pd-terminal-status-failed';
	var text = status === 'Success' ? 'Success' : 'Failed';
	$('<div id="terminal-status-line" class="pd-terminal-status-line ' + cls + '">' + text + '</div>').insertBefore('#terminal-output');
}

// Copy text to the clipboard, so an operator can paste it into email/Slack. navigator.clipboard
// needs a secure context, and this app is served over plain HTTP, so fall back to a
// hidden-textarea + execCommand('copy') - and if that ALSO fails (common and silent on mobile
// browsers), fall back one more level to a prompt() the operator can manually select-all + copy
// from, rather than lying that it worked. btn shows "Copied!" briefly on success.
function copyTextToClipboard(text, btn){
	function flashCopied(){
		var original = btn.text();
		btn.text('Copied!');
		setTimeout(function(){ btn.text(original); }, 1200);
	}
	function fallback(){
		if(!copyViaTextarea(text)){
			window.prompt('Copy failed automatically - select all and copy manually:', text);
		}else{
			flashCopied();
		}
	}
	if(navigator.clipboard && window.isSecureContext){
		navigator.clipboard.writeText(text).then(flashCopied, fallback);
	}else{
		fallback();
	}
}

// Epoch seconds from the device (Commissioned, Current Time) as a date/time in the devices' zone.
function formatDeviceEpoch(value){
	var n = parseInt(value);
	if(!(n > 1000000000)) return value;
	return new Date(n * 1000).toLocaleString('en-AU', {
		timeZone: piTimeZone, day: '2-digit', month: '2-digit', year: 'numeric',
		hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
	}).replace(',', '');
}

// Inspect (2026-11-03): the USB serial ports, the device plugged in, and Paula itself - see
// InspectProcessingHandler. Doubles as the "is the USB working?" check.
function renderInspect(data){
	var html = '<h6>USB ports</h6>';
	var ports = data.ports || [];
	if(!ports.length){
		html += '<div class="text-danger" style="margin-bottom:12px;">No USB serial devices seen at all - check the cables (and that the device is powered).</div>';
	}else{
		html += '<ul class="pd-inspect-ports">' + ports.map(function(p){
			return '<li><strong>' + escapeHtml(p.name) + '</strong> &middot; ' + escapeHtml(p.description || 'USB serial') + ' (' + escapeHtml(p.usbId) + ') &middot; '
				+ (p.role === 'paula' ? 'Paula' : 'device') + ' '
				+ (p.answered ? '<span style="color:#2e7d32">&#10003; answered</span>' : '<span class="text-danger">&#10007; no answer</span>') + '</li>';
		}).join('') + '</ul>';
	}
	html += '<h6>Device plugged in</h6>';
	html += data.targetFound ? productDefinitionTableHtml(data) : '<div class="text-muted" style="margin-bottom:12px;">' + escapeHtml(data.targetError || 'No device answered.') + '</div>';
	var paula = data.paula || {};
	html += '<h6>Paula (this unit)</h6>';
	if(paula.error){
		html += '<div class="text-danger">' + escapeHtml(paula.error) + '</div>';
		if(paula.runningFirmware) html += '<div>Running: ' + escapeHtml(paula.runningFirmware) + '</div>';
	}else{
		html += '<table class="table table-sm">'
			+ [['Name', paula.name], ['Firmware label', paula.firmware], ['Running', paula.runningFirmware || ''], ['Serial Number', paula.serialNumber],
			   ['Device Name', paula.deviceName], ['PCBs', paula.pcbs], ['Current Time', formatDeviceEpoch(paula.currenttime)], ['Port', paula.port || '']]
			.map(function(r){ return '<tr><th>' + escapeHtml(r[0]) + '</th><td>' + escapeHtml(r[1]) + '</td></tr>'; }).join('')
			+ '</table>';
	}
	$('#inspect-body').html(html);
}

function productDefinitionTableHtml(data){
	// Third element = already-escaped HTML (used instead of the plain value).
	var rows = [
		['Name', data.name],
		['Device Name', data.deviceName],
		['Short Name', data.deviceShortName],
		['Serial Number', data.serialNumber],
		['Firmware', data.firmware, firmwareInspectHtml(data)],
		['Running Build', '', data.runningBuild ? escapeHtml(formatBuildStamp(data.runningBuild)) : '<span class="text-muted">unknown (older firmware)</span>'],
		['Power Source', data.powerSource],
		['Battery', data.battery],
		['PCBs', data.pcbs],
		['Commissioned', formatDeviceEpoch(data.commissiondate)],
		['SSID', data.ssid],
		['Soft AP SSID', data.softApSsid],
		['Host Name', data.hostName],
		['Station Mode', data.stationMode],
		['Current Time', formatDeviceEpoch(data.currenttime)]
	];
	var html = '<table class="table table-sm">';
	$.each(rows, function(i, row){
		html += '<tr><th>' + escapeHtml(row[0]) + '</th><td>' + (row.length > 2 ? row[2] : escapeHtml(row[1])) + '</td></tr>';
	});
	html += '</table>';
	return html;
}

// The device saves the running build stamp along with the firmware label (SetProductDefinition),
// so a label left over from an earlier flash shows up here instead of passing as current.
// "Daffodil v55" -> the source on GitHub. DigitalStablesWatchDir tags every exported release with the
// bare version number on github.com/arifainchtein/<repo>, so v55 is /tree/55. Only used when the label
// is current - a stale label names code that isn't what's running. Opens in a new tab.
function firmwareSourceLink(firmware, labelHtml){
	var m = /^([A-Za-z0-9_.-]+) v(\d+)$/.exec((firmware || '').trim());
	if(!m) return labelHtml;
	var url = 'https://github.com/arifainchtein/' + encodeURIComponent(m[1]) + '/tree/' + m[2];
	return '<a class="pd-fw-link" href="' + url + '" target="_blank" rel="noopener">' + labelHtml + '</a>';
}

function firmwareInspectHtml(data){
	var label = escapeHtml(data.firmware || '');
	if(!data.runningBuild) return label;
	if(data.labelBuild && data.labelBuild === data.runningBuild){
		return firmwareSourceLink(data.firmware, label) + ' <span class="pd-fw-current">&#10003; current</span>';
	}
	return '<span class="pd-fw-stale">' + (label || 'no label') + ' &ndash; not current</span>' +
		'<div class="pd-fw-stale-note">Flashed without updating the label. Deploy again to fix it.</div>';
}

// YYMMDDhh -> "26100714 (07/10/26 14:00)"
function formatBuildStamp(stamp){
	var s = String(stamp);
	if(!/^\d{8}$/.test(s)) return s;
	return s + ' (' + s.substr(4, 2) + '/' + s.substr(2, 2) + '/' + s.substr(0, 2) + ' ' + s.substr(6, 2) + ':00)';
}

// Shared by "Send Command" and "Calibrate CSW" - see SendCommandProcessingHandler.
var streamChatRunning = false;
var streamChatTimer = null;

function loadStreamChatParticipants(){
	var $sel = $('#stream-chat-target');
	var previous = $sel.val();
	$sel.html('<option>Loading chats...</option>');
	$.ajax({
		type: "POST", url: "PaulaDeployerServlet", data: {formName: "StreamToChat", action: "participants"},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS){
				streamFileOnlyOption($sel, 'chats unavailable - ' + result[DATA_KEY]);
				return;
			}
			var data = JSON.parse(result[DATA_KEY]);
			$sel.empty();
			$sel.append($('<option>').val(STREAM_FILE_ONLY).text(STREAM_FILE_ONLY + ' (no WiFi needed)'));
			data.participants.forEach(function(name){
				$sel.append($('<option>').val(name).text(name));
			});
			if(previous && data.participants.indexOf(previous) >= 0) $sel.val(previous);
		},
		error: function(){ streamFileOnlyOption($sel, 'cannot reach FactoryChat'); }
	});
}

// Must match SerialChatStreamer.FILE_ONLY.
var STREAM_FILE_ONLY = 'File only';

function streamFileOnlyOption($sel, why){
	$sel.empty().append($('<option>').val(STREAM_FILE_ONLY).text(STREAM_FILE_ONLY + ' (' + why + ')'));
}

function loadStreamLogs(){
	$.ajax({
		type: "POST", url: "PaulaDeployerServlet", data: {formName: "StreamToChat", action: "logs"},
		success: function(raw){
			var result = JSON.parse(raw);
			var $logs = $('#stream-chat-logs');
			if(result[STATUS_KEY] !== STATUS_SUCCESS){ $logs.text(result[DATA_KEY]); return; }
			var logs = JSON.parse(result[DATA_KEY]);
			if(!logs.length){ $logs.html('<span class="text-muted">None yet.</span>'); return; }
			$logs.empty();
			logs.forEach(function(l){
				var kb = l.size < 1024 ? l.size + ' B' : Math.round(l.size / 1024) + ' KB';
				$logs.append($('<div class="d-flex align-items-center" style="gap:8px;padding:3px 0;border-bottom:1px solid #eee;">')
					.append($('<a style="flex:1;word-break:break-all;" download>').attr('href', 'captures/streamchat/' + encodeURIComponent(l.name) + '?download').text(l.name))
					.append($('<span class="text-muted" style="white-space:nowrap;">').text(kb))
					.append($('<button type="button" class="btn btn-outline-danger btn-sm stream-log-delete">').attr('data-name', l.name).html('&times;')));
			});
		}
	});
}

function refreshStreamChat(){
	$.ajax({
		type: "POST", url: "PaulaDeployerServlet", data: {formName: "StreamToChat", action: "status"},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS) return;
			var s = JSON.parse(result[DATA_KEY]);
			streamChatRunning = s.running;
			$('#stream-chat-toggle-btn').text(s.running ? 'Stop' : 'Start')
				.toggleClass('btn-success', !s.running).toggleClass('btn-danger', s.running);
			$('#stream-chat-target, #stream-chat-command').prop('disabled', s.running);
			var where = s.chat ? '<strong>' + escapeHtml(s.target) + '</strong> and ' : '';
			var fileTxt = s.file ? 'file <strong>' + escapeHtml(s.file) + '</strong>' : 'a file';
			var status = s.running
				? 'Streaming to ' + where + fileTxt + ' from ' + escapeHtml(s.port) + ': ' + s.linesRead + ' lines' + (s.chat ? ', ' + s.messagesSent + ' messages' : '')
				: (s.linesRead > 0 ? 'Stopped after ' + s.linesRead + ' lines, saved as ' + escapeHtml(s.file || '-') : 'Not streaming');
			if(s.lastError) status += '<div class="text-danger">' + escapeHtml(s.lastError) + '</div>';
			$('#stream-chat-status').html(status);
			var $body = $('#stream-chat-body');
			var atBottom = $body[0].scrollHeight - $body.scrollTop() - $body.outerHeight() < 30;
			$body.text((s.lines || []).join('\n'));
			if(atBottom) $body.scrollTop($body[0].scrollHeight);
		}
	});
}

// Where a command went (2026-11-11), e.g. "→ ttyUSB1 · Chinampa · 3c71bf4a2b10 (Paula is on ttyUSB0)".
// The device name is known once it has answered GetProductDefinition (run Inspect once after plugging in).
function commandTargetHtml(t){
	if(t && t.paula) return '<div class="pd-command-target">&rarr; <strong>Paula</strong>' + (t.port ? ' &middot; ' + escapeHtml(t.port) : '') + '</div>';
	if(!t || !t.port) return '';
	var who = t.device ? escapeHtml(t.device) : '<span class="text-muted">unidentified - run Inspect</span>';
	var html = '<div class="pd-command-target">&rarr; <strong>' + escapeHtml(t.port) + '</strong> &middot; ' + who
		+ (t.serialNumber ? ' &middot; ' + escapeHtml(t.serialNumber) : '')
		+ (t.paulaPort ? ' <span class="text-muted">(Paula is on ' + escapeHtml(t.paulaPort) + ')</span>' : '') + '</div>';
	if(t.others > 0) html += '<div class="text-danger">' + t.others + ' more device(s) plugged in - unplug the others to be sure which one answers.</div>';
	return html;
}

// Where the Send Command screen's typed commands go: 'device' (the bench device) or 'paula' (2026-11-11)
var sendCommandTo = 'device';

function sendCommand(command, to){
	$.ajax({
		type: "POST",
		url: "PaulaDeployerServlet",
		data: {formName: "SendCommand", command: command, to: to || 'device'},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] === STATUS_SUCCESS){
				var data = JSON.parse(result[DATA_KEY]);
				$('#send-command-body').html(commandTargetHtml(data.target) + '<pre class="pd-command-text">' + escapeHtml(data.response) + '</pre>');
			}else{
				$('#send-command-body').html('<div class="text-danger">' + escapeHtml(result[DATA_KEY]) + '</div>');
			}
		},
		error: function(){
			$('#send-command-body').html('<div class="text-danger">Request failed - is the device plugged in?</div>');
		}
	});
}

// Returns true/false - callers must check, since execCommand('copy') fails silently (especially
// on mobile) rather than throwing. Kept on-screen (opacity 0, not off-screen) and with an explicit
// setSelectionRange - iOS Safari won't select() a textarea it considers off-screen/hidden.
// Appended INSIDE the open Bootstrap modal (not document.body): Bootstrap 5's modal focus trap
// watches focusin on the whole document and yanks focus back inside the modal the instant it
// moves to an element outside it, which silently stole focus away from a body-level textarea
// before select()/execCommand('copy') could act on it - copy always "succeeded" but grabbed
// nothing.
function copyViaTextarea(text){
	var openModal = document.querySelector('.modal.show') || document.body;
	var ta = document.createElement('textarea');
	ta.value = text;
	ta.style.position = 'fixed';
	ta.style.top = '0';
	ta.style.left = '0';
	ta.style.opacity = '0';
	ta.style.fontSize = '16px';
	ta.contentEditable = true;
	ta.readOnly = false;
	openModal.appendChild(ta);
	ta.focus();
	ta.select();
	ta.setSelectionRange(0, text.length);
	var ok = false;
	try { ok = document.execCommand('copy'); } catch(e) { ok = false; }
	openModal.removeChild(ta);
	return ok;
}

function formatShortDate(epochMillis){
	if(!epochMillis) return '';
	return new Date(epochMillis).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}

function escapeHtml(s){
	if(s === undefined || s === null) return '';
	return String(s).replace(/[&<>"']/g, function(c){
		return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
	});
}

// ---------------------------------------------------------------- Nearby devices (2026-10-14)

var NEARBY_WIFI = {1: 'own hotspot', 2: 'router, no internet', 3: 'router + internet'};

function nearbyAgo(sec){
	if(sec < 60) return sec + ' s ago';
	if(sec < 3600) return Math.floor(sec / 60) + ' min ago';
	return Math.floor(sec / 3600) + ' h ' + Math.floor((sec % 3600) / 60) + ' min ago';
}

// The list itself: signalmap.js (loadSignalMapNearby, signalMapRowHtml).

// Paula's clock against the Pi's - Daffodils reject commands more than 15 min off.
function showNearbyClock(listing){
	if(listing.clockOffsetSec === undefined){ $('#nearby-clock').empty(); return; }
	var off = listing.clockOffsetSec, abs = Math.abs(off);
	var text = abs < 60 ? 'on time (' + off + ' s)' : (abs >= 3600 ? Math.floor(abs / 3600) + ' h ' : '') + Math.floor((abs % 3600) / 60) + ' min ' + (off > 0 ? 'fast' : 'slow');
	var color = abs < 60 ? '#2e7d32' : abs < 900 ? '#ef6c00' : '#c62828';
	var html = 'Paula\'s clock: <strong style="color:' + color + '">' + text + '</strong>'
		+ (listing.paulaClock ? ' <span class="text-muted">(Paula ' + escapeHtml(listing.paulaClock) + ', Pi ' + escapeHtml(listing.piClock) + ')</span>' : '');
	if(abs >= 900) html += ' - Daffodils will reject its commands';
	if(listing.piNtpSynced === false) html += '<div class="text-danger">The Pi\'s clock is not internet-synced - press Set Pi Time first.</div>';
	if(abs >= 60) html += ' <button type="button" class="btn btn-sm btn-warning" id="nearby-set-clock">Set Paula\'s clock</button>';
	// Paula.ino's firmwareVersion (2026-11-03) - none at all means a build from before it, without the ping
	html += '<div style="margin-top:4px;">Paula firmware: ' + (listing.firmware ? '<strong>' + escapeHtml(listing.firmware) + '</strong>'
		: '<span class="text-danger">older than Version 1 - no Ping; flash the current Paula.ino</span>') + '</div>';
	$('#nearby-clock').html(html);
}

var snifferTimer = null, snifferSequence = 0, snifferCount = 0;
// snifferSummary: label -> {count, last} (the label - device name or kind of packet - comes from PaulaRadio.labelOf)
var snifferSummary = {};

// Start / stop: Paula is told to print its packets (LoraSniffer#1/#0), and the page polls while on.
// session: opening / leaving the screen - the Pi starts / ends the capture file (not Pause/Resume).
function setSniffing(on, session){
	if(snifferTimer){ clearInterval(snifferTimer); snifferTimer = null; }
	$('#sniffer-toggle-btn').text(on ? 'Pause' : 'Resume');
	$('#sniffer-status').text(on ? 'Talking to Paula...' : 'Paused');
	$.ajax({
		type: "POST", url: "PaulaDeployerServlet", data: {formName: "LoraSniffer", action: on ? "start" : "stop", session: session},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS){
				$('#sniffer-status').text('');
				$('#sniffer-toggle-btn').text('Resume');
				appendSnifferHtml('<span class="pd-sniffer-bad">' + escapeHtml(result[DATA_KEY]) + '</span>');
				return;
			}
			if(!on) return;
			var started = JSON.parse(result[DATA_KEY]);
			snifferSequence = started.sequence;
			showSnifferCapture(started.capture);
			showSnifferCount();
			snifferTimer = setInterval(pollSniffer, 1000);
		},
		error: function(){
			$('#sniffer-status').text('Request failed');
			$('#sniffer-toggle-btn').text('Resume');
		}
	});
}

function pollSniffer(){
	$.ajax({
		type: "POST", url: "PaulaDeployerServlet", data: {formName: "LoraSniffer", action: "poll", after: snifferSequence},
		success: function(raw){
			var result = JSON.parse(raw);
			if(result[STATUS_KEY] !== STATUS_SUCCESS || !snifferTimer) return;
			var data = JSON.parse(result[DATA_KEY]);
			if(data.sequence < snifferSequence) snifferSequence = 0;  // Tomcat restarted
			data.packets.forEach(function(p){
				if(p.sequence <= snifferSequence) return;
				snifferSequence = p.sequence;
				snifferCount++;
				appendSnifferHtml(snifferPacketHtml(p));
				var entry = snifferSummary[p.label] || (snifferSummary[p.label] = {count: 0});
				entry.count++;
				entry.last = p.time;
			});
			if(data.packets.length) renderSnifferSummary();
			if(!data.connected) $('#sniffer-status').text('Paula not connected - is it plugged in?');
			else showSnifferCount();
		}
	});
}

function showSnifferCount(){
	$('#sniffer-status').text(snifferCount ? snifferCount + ' packet' + (snifferCount === 1 ? '' : 's') : 'Listening...');
}

// Where this session is being saved (FieldCaptures), linked so it can be opened from the phone.
function showSnifferCapture(capture){
	if(!capture){ $('#sniffer-capture').text('Not being saved - see the Pi\'s log'); return; }
	$('#sniffer-capture').html('Saving to <a href="captures/' + escapeHtml(capture) + '" target="_blank">captures/' + escapeHtml(capture) + '</a>'
		+ ' &middot; <a href="captures/" target="_blank">all captures</a>');
}

// 14:03:22 Cleotilde R -87 s 9.5  (R = RSSI, s = SNR, single spaces - short so a line fits a phone)
function snifferPacketHtml(p){
	if(p.raw) return escapeHtml(p.time + ' ' + p.raw);
	var rssiClass = p.rssi < -110 ? 'pd-sniffer-weak' : (p.rssi < -95 ? 'pd-sniffer-fair' : '');
	var line = escapeHtml(p.time) + ' ' + escapeHtml(p.label);
	line += ' <span class="' + rssiClass + '">R ' + p.rssi + '</span> s ' + Number(p.snr).toFixed(1);
	if(p.ok === false) line += ' <span class="pd-sniffer-bad">' + (p.type === 'WeatherForecastUpdate' ? 'BAD CODE' : 'BAD CHECKSUM') + '</span>';
	if(p.hex) line += '\n    ' + p.size + ' B: ' + escapeHtml(p.hex);
	return line;
}

// The summary as plain text, for Copy: "Cleotilde  12 received, last 14:03:22"
function snifferSummaryText(){
	var names = Object.keys(snifferSummary).sort();
	if(!names.length) return 'Summary: nothing heard yet';
	return 'Summary:\n' + names.map(function(name){
		var e = snifferSummary[name];
		return name + '  ' + e.count + ' received, last ' + e.last;
	}).join('\n');
}

function renderSnifferSummary(){
	var names = Object.keys(snifferSummary).sort();
	if(!names.length){
		$('#sniffer-summary-body').html('<tr><td colspan="3" class="text-muted">Nothing heard yet</td></tr>');
		return;
	}
	$('#sniffer-summary-body').html(names.map(function(name){
		var e = snifferSummary[name];
		return '<tr><td>' + escapeHtml(name) + '</td><td class="text-end">' + e.count + '</td><td class="text-end">' + escapeHtml(e.last) + '</td></tr>';
	}).join(''));
}

function appendSnifferHtml(html){
	var el = document.getElementById('sniffer-output');
	var wasScrolledToBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
	el.insertAdjacentHTML('beforeend', html + '\n');
	if(wasScrolledToBottom) el.scrollTop = el.scrollHeight;
}

// Clipsal Uart (2026-11-07): one ReadClipsal answer - {distanceMM, ultrasonicOk, tempC, tempProbes}.
// tempC is -99 when no probe answered. What to check when a sensor gives nothing.
function showClipsalReading(r, time){
	var hints = [];
	var distance = 'no data', temp = 'no data';
	if(r.ultrasonicOk == 1){
		distance = (r.distanceMM / 10).toFixed(1) + ' cm';
		$('#clipsal-distance').removeClass('pd-clipsal-bad').text(distance);
		if(r.distanceMM == 0) hints.push('Ultrasonic sends 0 mm: nothing in range, or the target is closer than ~3 cm.');
	}else{
		$('#clipsal-distance').addClass('pd-clipsal-bad').text('no data');
		hints.push('No ultrasonic data: check the Grove plug, the Paula pin 18 to J2 "18" wire, that J14 is OFF and nothing is in J2 "B", and that Paula\'s pin 18 jumper is on DIGITAL.');
	}
	if(r.tempProbes > 0 && r.tempC != -99){
		temp = Number(r.tempC).toFixed(2) + ' °C';
		$('#clipsal-temp').removeClass('pd-clipsal-bad').text(temp);
		if(r.tempC == 85) hints.push('85 °C is the DS18B20\'s power-on value - press Read Data again.');
	}else{
		$('#clipsal-temp').addClass('pd-clipsal-bad').text(r.tempProbes > 0 ? 'read failed' : 'no probe');
		temp = r.tempProbes > 0 ? 'read failed' : 'no probe';
		hints.push(r.tempProbes > 0
			? 'A DS18B20 was found but its reading failed - check the data wire in J1 "TEMP".'
			: 'No DS18B20 found: check its three wires in J1 (red V50, black GND, data TEMP), the Paula pin 33 to J2 "TEMP" wire, and that Paula\'s pin 33 jumper is on DIGITAL.');
	}
	$('#clipsal-hint').text(hints.join(' '));
	appendClipsalLog(time + '  distance ' + distance + '   water ' + temp);
}

// Clipsal 2US: {distance1MM, ultrasonic1Ok, distance2MM, ultrasonic2Ok}
function showClipsal2USReading(r, time){
	var hints = [], texts = [];
	[[1, '18', 'left'], [2, '33', 'right']].forEach(function(s){
		var n = s[0], tile = $('#clipsal2us-distance' + n), text;
		if(r['ultrasonic' + n + 'Ok'] == 1){
			text = (r['distance' + n + 'MM'] / 10).toFixed(1) + ' cm';
			tile.removeClass('pd-clipsal-bad').text(text);
			if(r['distance' + n + 'MM'] == 0) hints.push('Ultrasonic ' + n + ' sends 0 mm: nothing in range, or closer than ~3 cm.');
		}else{
			text = 'no data';
			tile.addClass('pd-clipsal-bad').text(text);
			hints.push('No data from ultrasonic ' + n + ': check the ' + s[2] + ' Grove plug, the Paula pin ' + s[1] + ' to J2 "' + s[1] + '" wire, and that Paula\'s pin ' + s[1] + ' jumper is on DIGITAL.');
		}
		texts.push('US' + n + ' ' + text);
	});
	$('#clipsal2us-hint').text(hints.join(' '));
	appendLogLine('#clipsal2us-output', time + '  ' + texts.join('   '));
}

// Clipsal Voltage Monitor: {inaFound, vbusV, vshuntMV, inaDieTempC, ntcV, v50V} from Paula.
// Current = shunt voltage / shunt resistance. NTC: the board's divider is V50 - 5.23k - node, node -
// (NTC || 30.1k) - GND, then 1k to TEMP (no load from the ADS1115, so TEMP = node voltage).
// V50 comes from AIN3 (V50_I) when it looks like a 5 V rail, else 5.0 V is assumed.
function showVoltageMonitorReading(r, time){
	var hints = [], details = [], log = [];
	if(r.inaFound == 1 && r.vbusV != -99){
		var v = Number(r.vbusV).toFixed(2) + ' V';
		$('#clipsalvm-voltage').removeClass('pd-clipsal-bad').text(v);
		log.push('battery ' + v);
		details.push('shunt ' + Number(r.vshuntMV).toFixed(3) + ' mV', 'INA228 chip ' + Number(r.inaDieTempC).toFixed(1) + ' \u00B0C');
		if(r.vbusV < 0.5) hints.push('Battery reads ~0 V: check VBAT/BAT_REF on J3 and the fuse, and that battery \u2212 shares GND with Paula (through the shunt, or JP1 when Paula has its own supply).');
		var shunt = parseFloat($('#clipsalvm-shunt').val());
		if(shunt > 0){
			var amps = r.vshuntMV / shunt;
			var a = (Math.abs(amps) < 10 ? amps.toFixed(3) : amps.toFixed(1)) + ' A';
			$('#clipsalvm-current').removeClass('pd-clipsal-bad').text(a);
			log.push('current ' + a);
		}else{
			$('#clipsalvm-current').addClass('pd-clipsal-bad').text('enter shunt');
			log.push('shunt ' + Number(r.vshuntMV).toFixed(3) + ' mV');
		}
		if(Math.abs(r.vshuntMV) > 160) hints.push('Shunt voltage is at the INA228\'s \u00B1163.84 mV limit - the current is off the scale.');
	}else{
		$('#clipsalvm-voltage, #clipsalvm-current').addClass('pd-clipsal-bad').text('no INA228');
		log.push('INA228 not found');
		hints.push('INA228 not found at 0x4F: check Paula J5 SDA/SCL to the monitor\'s J2 SDA/SCL (not swapped), and V50/GND on J1.');
	}
	if(r.ntcV != -99){
		var v50 = (r.v50V >= 4.5 && r.v50V <= 5.6) ? Number(r.v50V) : 5.0;
		var vt = Number(r.ntcV), beta = parseFloat($('#clipsalvm-beta').val()) || 3950;
		details.push('TEMP ' + vt.toFixed(3) + ' V of ' + v50.toFixed(2) + ' V');
		if(vt < 0.05){
			$('#clipsalvm-temp').addClass('pd-clipsal-bad').text('0 V');
			hints.push('TEMP reads 0 V: check the Paula 33 to J2 TEMP wire, and that Paula\'s 33 jumper is on ANALOG.');
			log.push('NTC 0 V');
		}else if(vt >= v50 * 0.83){
			// open NTC: the node sits at V50 x 30.1k / (5.23k + 30.1k) = 0.85 x V50
			$('#clipsalvm-temp').addClass('pd-clipsal-bad').text('no NTC');
			hints.push('No NTC on J5 (TEMP reads the open-circuit ' + vt.toFixed(2) + ' V).');
			log.push('no NTC');
		}else{
			var rp = 5230 * vt / (v50 - vt);
			var rntc = 1 / (1 / rp - 1 / 30100);
			var tc = 1 / (1 / 298.15 + Math.log(rntc / 10000) / beta) - 273.15;
			var t = tc.toFixed(1) + ' \u00B0C';
			$('#clipsalvm-temp').removeClass('pd-clipsal-bad').text(t);
			details.push('NTC ' + (rntc / 1000).toFixed(2) + ' k\u03A9');
			log.push('battery temp ' + t);
		}
	}else{
		$('#clipsalvm-temp').addClass('pd-clipsal-bad').text('no ADS1115');
		hints.push('Paula\'s ADS1115 didn\'t answer.');
	}
	$('#clipsalvm-detail').text(details.join(' \u00B7 '));
	$('#clipsalvm-hint').text(hints.join(' '));
	appendLogLine('#clipsalvm-output', time + '  ' + log.join('   '));
}

function appendLogLine(selector, line){
	var out = $(selector);
	out.text(out.text() + (out.text() ? '\n' : '') + line);
	out.scrollTop(out[0].scrollHeight);
}

function appendClipsalLog(line){
	var out = $('#clipsal-output');
	out.text(out.text() + (out.text() ? '\n' : '') + line);
	out.scrollTop(out[0].scrollHeight);
}

// ---------------------------------------------------------------- Test Soil Sensor (2026-11-27)

// The visit being put together: the good readings (each {time, values..., raw}), the photos (JPEG data
// URLs, already shrunk) and, once saved, its id on the Pi.
var soilVisit = {readings: [], photos: [], savedId: null};
var SOIL_TILES = ['moist', 'temp', 'ph', 'ec', 'n', 'p', 'k', 'salt'];
var SOIL_DECIMALS = {moist: 1, temp: 1, ph: 1, ec: 0, n: 0, p: 0, k: 0, salt: 0};
var SOIL_UNITS = {moist: '%', temp: ' °C'};
// "Copy Reading" (2026-12-05): the last good reading as plain text, one value per line
var SOIL_LABELS = {moist: 'Moisture', temp: 'Soil temp', ph: 'pH', ec: 'EC uS/cm', n: 'N mg/kg', p: 'P mg/kg', k: 'K mg/kg', salt: 'Salt'};
var lastSoilReadingText = '';

function resetSoilVisit(){
	soilVisit = {readings: [], photos: [], savedId: null};
	$('#soil-send-btn').prop('disabled', false).text('Send to Annabelle');
	$('#soil-send-status').text('');
	try{ var r = localStorage.getItem('pdSoilReceiver'); if(r) $('#soil-receiver').val(r); }catch(e){}
	$('#soil-photo-previews').empty();
	$('#soil-note').val('');
	$('#soil-save-btn').prop('disabled', false).text('Save Visit');
	showSoilKept();
}

function loadSoilPlants(){
	$.ajax({url: "PaulaDeployerServlet", type: "POST", data: {formName: "SoilTest", action: "plants"}, dataType: "json",
		success: function(result){
			if(result[STATUS_KEY] != STATUS_SUCCESS) return;
			var list = $('#soil-plant-list').empty();
			JSON.parse(result[DATA_KEY]).forEach(function(name){ list.append($('<option>').attr('value', name)); });
		}});
}

function showSoilKept(){
	var n = soilVisit.readings.length, p = soilVisit.photos.length;
	if(soilVisit.savedId){
		$('#soil-readings-kept').html('Saved as <a target="_blank" href="soiltests/' + encodeURIComponent(soilVisit.savedId) + '/">'
			+ escapeHtml(soilVisit.savedId) + '</a>. Anything added now goes into a new visit.');
		return;
	}
	$('#soil-readings-kept').text(n == 0 ? 'No readings kept yet. Every good reading is kept for this visit.'
		: n + ' reading' + (n == 1 ? '' : 's') + ' kept for this visit' + (p ? ', ' + p + ' photo' + (p == 1 ? '' : 's') : '')
		  + '. The last one is the one that counts (pH settles after 5+ minutes).');
}

function showSoilReading(r, time){
	appendLogLine('#soil-output', time + '  ' + (r.line || ''));
	$('#soil-diag').text('Tries ' + r.tries + ', echo ' + (r.echo == 1 ? 'yes' : 'no') + '. This session: '
		+ r.sent + ' sent, own echo on ' + r.echoes + ' of ' + r.sent + ', ' + r.good + ' good, '
		+ r.bad + ' garbled/exception, ' + r.noReply + ' no reply.');
	if(r.soilOk == 1){
		$('#soil-hint').text(r.settled === undefined ? 'Single reading (Paula\'s firmware is older than v19, so it did not wait to settle).'
			: r.settled == 1 ? 'Steady after ' + r.settleSeconds + ' s (' + r.readings + ' reads).'
			: 'Not steady after ' + r.settleSeconds + ' s - pH or moisture still changing. Kept anyway; press Read Soil again to re-check.');
		SOIL_TILES.forEach(function(k){
			$('#soil-' + k).removeClass('pd-clipsal-bad').text(Number(r[k]).toFixed(SOIL_DECIMALS[k]) + (SOIL_UNITS[k] || ''));
		});
		lastSoilReadingText = 'Soil reading ' + new Date().toLocaleString('en-AU') + ' (probe ' + r.addr + ')\n'
			+ SOIL_TILES.map(function(k){ return SOIL_LABELS[k] + ': ' + Number(r[k]).toFixed(SOIL_DECIMALS[k]) + (SOIL_UNITS[k] || ''); }).join('\n');
		$('#soil-copy-reading-btn').prop('disabled', false);
		rememberSoilAddress(r.addr);
		if(soilVisit.savedId) resetSoilVisit();  // the last visit is saved - this reading starts a new one
		var kept = {time: new Date().toISOString(), address: r.addr, raw: r.raw};
		SOIL_TILES.forEach(function(k){ kept[k] = Number(r[k]); });
		soilVisit.readings.push(kept);
		showSoilKept();
		return;
	}
	$('.pd-soil-tiles .pd-clipsal-tile-value').addClass('pd-clipsal-bad').text('no data');
	lastSoilReadingText = '';
	$('#soil-copy-reading-btn').prop('disabled', true);
	var why = {
		noReply: r.echoes == 0
			? 'Nothing came back, not even Paula\'s own request. Check the pin 18 to J2 TX and SCL to J2 DE wires, the J5 V50/GND power, that R2 is bridged (RX under 0.5 V), and that both Paula jumpers are on DIGITAL.'
			: 'Paula hears her own request but the probe never answers. Check the probe power (J3), swap A and B, and check the address (factory default 2).',
		garbled: 'A reply came back but it is garbled: A/B swapped, two probes on one address, a long cable without the J6 termination, or noise.',
		implausible: 'The probe answered with values that cannot be a 7-in-1 soil probe: is it a different sensor on this address?'
	};
	var msg = why[r.result] || (String(r.result).indexOf('exception') == 0
		? 'The probe refused the read (Modbus ' + r.result + '): it may be a different model.' : 'No reading: ' + r.result);
	$('#soil-hint').text(msg);
}

// Phone photos are 3-12 MB; shrunk here to 1600 px JPEG (~300-600 KB) so they go up as one ordinary POST
// field each, well under Tomcat's 2 MB form limit, and stay sharp enough for leaf detail.
function addSoilPhoto(file){
	if(soilVisit.savedId) resetSoilVisit();
	var reader = new FileReader();
	reader.onload = function(){
		var img = new Image();
		img.onload = function(){
			var max = 1600, w = img.width, h = img.height, scale = Math.min(1, max / Math.max(w, h));
			var canvas = document.createElement('canvas');
			canvas.width = Math.round(w * scale);
			canvas.height = Math.round(h * scale);
			canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
			var dataUrl = canvas.toDataURL('image/jpeg', 0.85);
			soilVisit.photos.push({dataUrl: dataUrl, takenAt: new Date(file.lastModified || Date.now()).toISOString()});
			$('#soil-photo-previews').append($('<img>').attr('src', dataUrl));
			showSoilKept();
		};
		img.src = reader.result;
	};
	reader.readAsDataURL(file);
}

// done (optional): called with the visit's id once it and its photos are saved - Send to Annabelle uses it to
// save an unsaved visit first (2026-11-27: one button instead of Save, then Send)
function saveSoilVisit(done){
	if(typeof done !== 'function') done = null;
	var plant = $.trim($('#soil-plant').val());
	var status = $('#soil-save-status');
	if(!plant){ status.text('Give the plant a name first, so its visits stay together.'); return; }
	if(soilVisit.readings.length == 0 && soilVisit.photos.length == 0 && !$.trim($('#soil-note').val())){
		status.text('Nothing to save yet: read the soil, add a photo or write a note.');
		return;
	}
	var btn = $('#soil-save-btn').prop('disabled', true).text('Saving...');
	var forId = $('#soil-for').val();
	var visit = {plant: plant, note: $('#soil-note').val(), readings: soilVisit.readings,
		target: forId, arrivals: forId ? $('#soil-arrivals').is(':checked') : false,
		subjectType: $('#soil-type').val(), area: forId ? '' : $('#soil-area').val(),
		probeAddress: parseInt($('#soil-address').val(), 10), clientTime: new Date().toString()};
	$.ajax({url: "PaulaDeployerServlet", type: "POST", data: {formName: "SoilTest", action: "save", visit: JSON.stringify(visit)}, dataType: "json",
		success: function(result){
			if(result[STATUS_KEY] != STATUS_SUCCESS){
				btn.prop('disabled', false).text('Save Visit');
				status.text('Not saved: ' + result[DATA_KEY]);
				return;
			}
			var id = JSON.parse(result[DATA_KEY]).id;
			uploadSoilPhotos(id, 0, function(failed){
				soilVisit.savedId = id;
				btn.text('Saved');
				$('#soil-send-btn').prop('disabled', false);
				status.text(failed ? failed + ' photo(s) did not upload - the visit is saved without them.' : '');
				showSoilKept();
				loadSoilPlants();
				if(done) done(id);
			});
		},
		error: function(){
			btn.prop('disabled', false).text('Save Visit');
			status.text('Request failed - is the Pi reachable?');
		}});
}

function uploadSoilPhotos(id, i, done, failed){
	failed = failed || 0;
	if(i >= soilVisit.photos.length){ done(failed); return; }
	$('#soil-save-status').text('Uploading photo ' + (i + 1) + ' of ' + soilVisit.photos.length + '...');
	var photo = soilVisit.photos[i];
	$.ajax({url: "PaulaDeployerServlet", type: "POST", dataType: "json",
		data: {formName: "SoilTest", action: "photo", id: id, takenAt: photo.takenAt, jpeg: photo.dataUrl.replace(/^data:image\/jpeg;base64,/, '')},
		success: function(result){ uploadSoilPhotos(id, i + 1, done, failed + (result[STATUS_KEY] == STATUS_SUCCESS ? 0 : 1)); },
		error: function(){ uploadSoilPhotos(id, i + 1, done, failed + 1); }});
}

// Sends the saved visit to the Teleonome's Field Packet Receiver as a SoilVisit field packet (2026-11-27,
// SoilTestProcessingHandler action=send). Paula gives a fresh TOTP code for each send, so a visit saved
// in the orchard can be sent later, when Annabelle is reachable. Sending again is harmless.
function sendSoilVisit(id){
	if(!id) return;
	var btn = $('#soil-send-btn').prop('disabled', true).text('Sending...');
	var status = $('#soil-send-status').text('');
	$.ajax({url: "PaulaDeployerServlet", type: "POST", dataType: "json",
		data: {formName: "SoilTest", action: "send", id: id, receiver: $.trim($('#soil-receiver').val())},
		success: function(result){
			if(result[STATUS_KEY] != STATUS_SUCCESS){
				btn.prop('disabled', false).text('Send to Annabelle');
				status.text('Not sent: ' + result[DATA_KEY]);
				return;
			}
			var r = JSON.parse(result[DATA_KEY]);
			btn.text(r.status == 'Already Received' ? 'Already there' : 'Sent');
			status.text(r.status + ' by ' + r.receiver + ' (' + r.kb + ' KB). At her next Async Cycle Annabelle checks the code with her ESP32 (it must be used within 15 minutes) and adds the visit to the plant\'s record. If it is refused, Send again gets a fresh code.');
		},
		error: function(){
			btn.prop('disabled', false).text('Send to Annabelle');
			status.text('Request failed - is the Pi reachable?');
		}});
}

function rememberSoilAddress(a){
	try{ localStorage.setItem('pdSoilAddress', String(a)); }catch(e){}
}

// "Find Probe" (2026-11-27, Paula.ino v18 FindSoil): asks addresses 1-247, 24 at a time, and stops at the first
// group where something answers. Probes leave the factory on 2 (or 1); Gloria's ModbusSensorBus moves the ones it
// finds to 10 and up, so the first group usually has it. Takes ~6 s per group.
var SOIL_FIND_GROUP = 24;
function findSoilProbe(from){
	var to = Math.min(247, from + SOIL_FIND_GROUP - 1);
	var btn = $('#soil-find-btn').prop('disabled', true).text('Finding...');
	var status = $('#soil-find-status').text('Asking addresses ' + from + '-' + to + '...');
	$('#soil-read-btn').prop('disabled', true);
	function done(){ btn.prop('disabled', false).text('Find Probe'); $('#soil-read-btn').prop('disabled', false); }
	$.ajax({url: "PaulaDeployerServlet", type: "POST", dataType: "json", timeout: 30000,
		data: {formName: "SoilTest", action: "find", from: from, to: to},
		success: function(result){
			if(result[STATUS_KEY] != STATUS_SUCCESS){ done(); status.text(result[DATA_KEY]); return; }
			var r = JSON.parse(result[DATA_KEY]);
			if(r.found){
				done();
				var list = r.found.split(',');
				$('#soil-address').val(list[0]);
				rememberSoilAddress(list[0]);
				status.text('Found on ' + list.join(', ') + (list.length > 1 ? ' - more than one device: using ' + list[0] + '.' : '.') + ' Press Read Soil.');
				return;
			}
			if(r.echoes == 0){
				done();
				status.text('No echo of Paula\'s own requests - check the TX / DE / RX wiring and that R2 is bridged before searching further.');
				return;
			}
			if(to >= 247){
				done();
				status.text('Nothing answered on 1-247' + (r.garbled > 0 ? ' (' + r.garbled + ' garbled replies: try swapping A and B)' : '') + '. Check the probe power (J3) and A/B, or its baud rate (9600).');
				return;
			}
			findSoilProbe(to + 1);
		},
		error: function(){ done(); status.text('Request failed - is Paula plugged in?'); }});
}

// Paula's clock (2026-11-27): the code that goes with each field packet is made from it, and Annabelle's ESP32
// refuses a code more than one 30 s step ahead, so it is shown on the screen and checked before every send.
// Compared with this phone's clock (set by the phone network, so right even when the Pi is offline) and the Pi's.
var SOIL_CLOCK_MAX_OFF_SECONDS = 25;
var paulaClockOffsetMillis = null;  // Paula's clock minus this phone's, for the header

function soilClockDiffText(sec){
	var a = Math.abs(sec);
	if(a < 3) return 'right';
	var t = a < 90 ? Math.round(a) + ' s' : a < 5400 ? Math.round(a / 60) + ' min' : (a / 3600).toFixed(1) + ' h';
	return t + (sec > 0 ? ' ahead' : ' behind');
}

// done(offSeconds against the phone, or null) when given
function readPaulaClock(done){
	$.ajax({url: "PaulaDeployerServlet", type: "POST", dataType: "json", data: {formName: "PaulaClock", action: "get"},
		success: function(result){
			if(result[STATUS_KEY] != STATUS_SUCCESS){
				paulaClockOffsetMillis = null;
				$('#header-paula-time').text('Paula: ' + result[DATA_KEY]).addClass('pd-time-off');
				$('#soil-clock-text').text('?');
				$('#soil-clock-diff').attr('class', 'pd-soil-off').text(result[DATA_KEY]);
				if(done) done(null);
				return;
			}
			var off = showPaulaClock(JSON.parse(result[DATA_KEY]));
			if(done) done(off);
		},
		error: function(){ $('#soil-clock-text').text('?'); if(done) done(null); }});
}

function showPaulaClock(c){
	paulaClockOffsetMillis = c.paulaMillis - Date.now();
	renderHeaderTime();
	var off = (c.paulaMillis - Date.now()) / 1000;
	var piOff = (c.piMillis - Date.now()) / 1000;
	$('#soil-clock-text').text(c.paulaText);
	$('#soil-clock-diff').attr('class', Math.abs(off) > SOIL_CLOCK_MAX_OFF_SECONDS ? 'pd-soil-off' : 'pd-soil-ok')
		.text('(' + soilClockDiffText(off) + ' against this phone)');
	$('#soil-clock-pi').text('The Pi\'s clock is ' + soilClockDiffText(piOff) + ' against this phone'
		+ (c.piNtp === true ? ', NTP-synced.' : c.piNtp === false ? ', not NTP-synced (no internet?) - use "Set from this phone".' : '.'));
	return off;
}

function setPaulaClock(source){
	var btns = $('#soil-clock-phone-btn, #soil-clock-pi-btn, #paula-time-btn').prop('disabled', true);
	$.ajax({url: "PaulaDeployerServlet", type: "POST", dataType: "json",
		data: {formName: "PaulaClock", action: "set", source: source, phoneMillis: Date.now()},
		success: function(result){
			btns.prop('disabled', false);
			if(result[STATUS_KEY] != STATUS_SUCCESS){
				$('#soil-clock-diff').attr('class', 'pd-soil-off').text(result[DATA_KEY]);
				alert('Could not set Paula\'s time: ' + result[DATA_KEY]);
				return;
			}
			showPaulaClock(JSON.parse(result[DATA_KEY]));
		},
		error: function(){ btns.prop('disabled', false); }});
}

// "For" (2026-11-27): Annabelle's plants and beds, by area, from her Field Records (SoilTest action=subjects). An
// existing one: the visit goes straight onto its timeline (unless "Leave in Arrivals anyway"). New: name, Plant or
// Bed, and a suggested area - it waits in Annabelle's Arrivals until it is filed there.
var soilSubjects = [];
function loadSoilSubjects(){
	var keep = $('#soil-for').val();
	$('#soil-for-status').text('Asking Annabelle for her plants and beds...');
	$.ajax({url: "PaulaDeployerServlet", type: "POST", dataType: "json", timeout: 20000,
		data: {formName: "SoilTest", action: "subjects", receiver: $.trim($('#soil-receiver').val())},
		success: function(result){
			if(result[STATUS_KEY] != STATUS_SUCCESS){ $('#soil-for-status').text(result[DATA_KEY] + ' - you can still send it as new.'); return; }
			var d = JSON.parse(result[DATA_KEY]);
			soilSubjects = d.Subjects || [];
			var sel = $('#soil-for').empty().append($('<option value="">').text('New plant or bed (waits in Arrivals)'));
			var byArea = {};
			soilSubjects.forEach(function(x){ (byArea[x.Area || ''] = byArea[x.Area || ''] || []).push(x); });
			Object.keys(byArea).sort(function(a, b){ return (a === '') - (b === '') || a.localeCompare(b); }).forEach(function(area){
				var g = $('<optgroup>').attr('label', area || 'Not in an area');
				byArea[area].forEach(function(x){ g.append($('<option>').val(x['Record Id']).text(x.Name + (x.Type === 'Bed' ? ' (bed)' : ''))); });
				sel.append(g);
			});
			var areaSel = $('#soil-area').empty().append($('<option value="">').text('Area: decide on Annabelle'));
			(d.Areas || []).forEach(function(a){ areaSel.append($('<option>').val(a).text(a)); });
			if(keep && soilSubjects.some(function(x){ return x['Record Id'] === keep; })) sel.val(keep);
			$('#soil-for-status').text(soilSubjects.length + ' plants and beds on Annabelle.');
			soilForChanged();
		},
		error: function(){ $('#soil-for-status').text('Could not ask Annabelle - you can still send it as new.'); }});
}
function soilForChanged(){
	var id = $('#soil-for').val();
	var x = soilSubjects.filter(function(s){ return s['Record Id'] === id; })[0];
	$('#soil-new-subject').toggle(!x);
	$('#soil-arrivals-box').toggle(!!x);
	if(x) $('#soil-plant').val(x.Name);
}
