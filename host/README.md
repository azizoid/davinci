# Resolve Host Bridge

The bridge is an optional native macOS boundary between the Docker editor and DaVinci Resolve's scripting API. It must run on the host because Resolve's scripting module and application process are native macOS components.

The default path creates an FCPXML file for manual import. Bridge mode requires external scripting and accepts `plan/resolve-request.json`, which contains the frame rate, source ranges, framing, and requested outputs. The bridge listens on port 8787 and requires its generated token. Restart the bridge after updating the CLI so both processes use the same request version.
