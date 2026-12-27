# Diagnosing gaps in bot audio

Volna and YDLS deliver encoded audio over HTTP. The plugin feeds the winning response to FFmpeg, which creates a new Opus RTP stream for Sharkord's local PlainTransport. Sharkord forwards audio to each listener over WebRTC. A delay on the HTTP input can interrupt playback even when every RTP sequence number arrives.

## Isolate the affected hop

1. Compare the same interval for two listeners. In browser WebRTC stats, select the bot's inbound audio stream and compare changes in `packetsLost`, `packetsDiscarded`, `jitter`, and `concealedSamples` where available. Start a new interval when the SSRC changes or playback seeks. A lifetime loss counter alone cannot locate a dropout.
2. Compare those changes with the audio producer's inbound RTP stats in mediasoup. Rising loss at the producer points to the local UDP hop. If only one listener reports increasing loss, inspect that listener's network and WebRTC transport. If sequence numbers remain continuous but concealment increases, check packet timing and input starvation.
3. Check FFmpeg logs around the gap. A clock reset after a manual pause is expected. Repeated resets during uninterrupted playback warrant checking HTTP delivery, CPU throttling and scheduler delays. Pacing cannot supply missing input audio.

## Local reproduction

Run `FFMPEG_TEST_BIN=/absolute/path/to/ffmpeg bun test tests/rtp-pacing.test.ts` on Linux using the plugin's FFmpeg build. The check uses synthetic audio and a loopback UDP receiver. It covers the sender up to the local socket. It does not measure the mediasoup worker or listener network.

Custom FFmpeg builds need `aresample`, `atrim`, `asetnsamples`, `asetpts`, `arealtime` and `libopus`. Above 256 kb/s the sender uses shorter constant-size frames to stay within the RTP packet budget. This doubles the packet rate, so use the default 128 kb/s when investigating congestion.
