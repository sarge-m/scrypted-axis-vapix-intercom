# AXIS VAPIX Intercom

Native two-way audio for compatible AXIS cameras and
door stations using the VAPIX audio API.

Designed for devices without ONVIF RTSP audio
backchannel support.

## Configuration Requirements

This extension automatically inherits the IP address,
HTTP port, username and password from the existing
ONVIF camera configuration in Scrypted.

Older AXIS devices may maintain separate ONVIF and
native VAPIX user accounts.

**The same username and password must exist in both
account databases.**

1. Log in to the AXIS web interface.
2. Navigate to Setup > System Options > Security > Users.
3. Create a native AXIS user matching the ONVIF credentials.
4. Assign Operator permissions or the minimum permissions
   required for native audio transmission.
5. Enable AXIS VAPIX Intercom on the camera in Scrypted.
6. Run Test VAPIX Connection.
7. Run Test Speaker to verify audible playback.

No separate credentials are configured in this plugin.

## Camera Settings

- **Test VAPIX Connection:** Verify authentication and
  detect native audio capabilities.
- **Test Speaker:** Play a short test tone through the
  camera speaker.
- **Detected Audio Output:** Last detected speaker capability.
- **Supported Audio Decoders:** Audio decoder formats
  advertised by the camera.
- **Talkback Audio Gain:** Adjust playback volume between
  -20 and +20 dB.
- **Maximum Talkback Duration:** Select a session limit
  between 30 seconds and 30 minutes.
- **Diagnostic Logging:** Enable additional troubleshooting
  information.

The default maximum talkback duration is five minutes.

Changes to audio gain and maximum duration take effect
on the next talkback session.

## Automatic Session Management

The plugin automatically manages authentication,
connection timeouts, audio inactivity, session
cancellation and resource cleanup.

AXIS receiver configuration is detected automatically.
No camera timeout modifications are required.

Audio configuration is cached in memory for up to
60 seconds per camera. Displayed capabilities remain
visible after the temporary cache expires, until
configuration changes or the plugin restarts.

Each new audio connection performs HTTP Digest
authentication.

## Troubleshooting

- **HTTP 401:** Verify that matching native VAPIX and
  ONVIF accounts exist.
- **HTTP 403:** Verify user permissions for audio playback.
- **HTTP 408:** May indicate that the AXIS audio receiver
  closed an inactive connection. Consult the session log.
- **No sound:** Run Test Speaker and verify camera output
  configuration.
- **Connection timeout:** Verify network connectivity
  and the inherited camera HTTP port.

The diagnostic console provides receiver timeout,
receiver buffer, duplex mode, audio capabilities,
authentication timing and session statistics.

A successful HTTP speaker test does not guarantee
audible playback. Confirm the tone at the camera.

## Compatibility

Tested with AXIS A8105-E and Apple Home.

Other AXIS devices supporting VAPIX audio transmission
may also be compatible.

## Security

Audio is transmitted over HTTP using Digest
authentication. The audio itself is not encrypted.

Use this extension on a trusted camera network.

Credentials are inherited automatically and are not
intentionally written to diagnostic logs.

## Technical Details

- Native AXIS VAPIX HTTP audio transmission.
- G.711 mu-law, 8000 Hz, mono, 64 kbps.
- Independent intercom sessions per camera.
- Automatic credential inheritance.
- Dynamic audio capability detection.
- Temporary configuration caching.
- Cancellable HTTP requests.
- Automatic resource cleanup.
- Configurable maximum talkback duration.
- Session statistics and diagnostic logging.
