# Independent ETP 1.2 client check: fetpapi (C++ / Avro C++) against OpenWITSML's Etp12Store.
#   pip install fetpapi            then: python tools/interop/fetpapi_probe.py ws://127.0.0.1:7412/ "<log or ChannelSet uri>"
import sys, time, threading, uuid, json
import fetpapi

url = sys.argv[1] if len(sys.argv) > 1 else "ws://127.0.0.1:7414/"
log_uri = sys.argv[2] if len(sys.argv) > 2 else "eml:///witsml14.well(Noor-SIM-1)/witsml14.wellbore(Noor-SIM-1-WB1)/witsml14.log(TIME-SIM)"
result = {"client": "fetpapi " + getattr(fetpapi, "__version__", "0.5.0"), "url": url}

init = fetpapi.InitializationParameters(str(uuid.uuid4()), url)
session = fetpapi.createClientSession(init, "")
session.setTimeOut(10000)
t = threading.Thread(target=session.run, daemon=True)
t0 = time.perf_counter()
t.start()
while session.isEtpSessionClosed() and time.perf_counter() - t0 < 10:
    time.sleep(0.02)
if session.isEtpSessionClosed():
    print(json.dumps({**result, "error": "session did not open within 10 s"})); sys.exit(1)
result["session_open_ms"] = round((time.perf_counter() - t0) * 1000)

try:
    ds = session.getDataspaces()
    result["dataspaces"] = [d.uri for d in ds]

    ctx = fetpapi.ContextInfo(); ctx.uri = "eml:///"; ctx.depth = 1
    top = session.getResources(ctx, fetpapi.ContextScopeKind_targets, countObjects=True)
    result["root_resources"] = [{"uri": r.uri, "name": r.name, "targets": r.get_targetCount() if r.has_targetCount() else None} for r in top]

    ctx2 = fetpapi.ContextInfo(); ctx2.uri = top[0].uri; ctx2.depth = 3
    deep = session.getResources(ctx2, fetpapi.ContextScopeKind_targetsOrSelf)
    result["below_first_depth3"] = len(deep)
    result["channels_seen"] = sum(1 for r in deep if ("logCurveInfo" in r.uri or ".Channel(" in r.uri))

    uris = fetpapi.MapStringString()
    uris["0"] = top[0].uri
    uris["1"] = log_uri
    uris["2"] = "eml:///witsml21.Well(99999999-9999-4999-8999-999999999999)"
    objs = session.getDataObjects(uris)
    result["data_objects"] = {k: {"uri": objs[k].resource.uri, "format": objs[k].format, "bytes": len(objs[k].data)} for k in objs.keys()}
    result["first_object_data_head"] = objs["0"].data[:80] if "0" in objs.keys() else None
except Exception as e:
    result["error"] = f"{type(e).__name__}: {e}"

session.close()
t.join(5)
result["closed_cleanly"] = session.isEtpSessionClosed()
print(json.dumps(result, indent=1))
