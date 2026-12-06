# Independent ETP 1.2 client check: pyetp (pure Python, pydantic models, gzip) against OpenWITSML's Etp12Store.
#   pip install pyetp              then: python tools/interop/pyetp_probe.py ws://127.0.0.1:7415/ "<ChannelSet uri>"  (pyetp needs uuid-style URIs: use tools/interop/store21.mjs)
import asyncio, sys, json, time, logging
import pyetp
from pyetp import etp_connect
from energistics.etp.v12.protocol import discovery, store, dataspace, core
from energistics.etp.v12.datatypes.object import ContextInfo, ContextScopeKind
from energistics.base import Protocol, Role

logging.basicConfig(level=logging.WARNING)
url = sys.argv[1] if len(sys.argv) > 1 else "ws://127.0.0.1:7414/"
log_uri = sys.argv[2] if len(sys.argv) > 2 else "eml:///witsml14.well(Noor-SIM-1)/witsml14.wellbore(Noor-SIM-1-WB1)/witsml14.log(TIME-SIM)"

async def main():
    result = {"client": f"pyetp {pyetp.__version__}", "url": url}
    t0 = time.perf_counter()
    async with etp_connect(url, etp_timeout=10) as c:
        result["session_open_ms"] = round((time.perf_counter() - t0) * 1000)
        result["server"] = f"{c.server_application_name} {c.server_application_version}"
        result["negotiated_protocols"] = [int(p.protocol) for p in c.negotiated_protocols]
        result["compression"] = c.negotiated_compression.name if c.negotiated_compression else None
        result["max_size"] = c.max_size

        pong = await c.send_and_recv(core.Ping(current_date_time=int(time.time() * 1_000_000)))
        result["ping"] = type(pong[0]).__name__

        ds = await c.send_and_recv(dataspace.GetDataspaces())
        result["dataspaces"] = [d.uri for body in ds for d in body.dataspaces]

        top = await c.send_and_recv(discovery.GetResources(context=ContextInfo(uri="eml:///", depth=1, data_object_types=[], navigable_edges="Primary"), scope=ContextScopeKind.TARGETS, count_objects=True))
        res = [r for body in top for r in body.resources]
        result["root_resources"] = [{"uri": r.uri, "name": r.name, "targets": r.target_count} for r in res]

        deep = await c.send_and_recv(discovery.GetResources(context=ContextInfo(uri=res[0].uri, depth=3, data_object_types=[], navigable_edges="Primary"), scope=ContextScopeKind.TARGETS_OR_SELF, count_objects=False))
        deep_res = [r for body in deep for r in body.resources]
        result["below_first_depth3"] = len(deep_res)
        result["channels_seen"] = sum(1 for r in deep_res if ("logCurveInfo" in r.uri or ".Channel(" in r.uri))
        result["multipart_parts"] = len(deep)

        objs = await c.send_and_recv(store.GetDataObjects(uris={"0": res[0].uri, "1": log_uri}, format="xml"))
        got = {k: v for body in objs for k, v in body.data_objects.items()}
        result["data_objects"] = {k: {"uri": v.resource.uri, "format": v.format, "bytes": len(v.data)} for k, v in got.items()}
        result["first_object_data_head"] = got["0"].data[:80].decode() if "0" in got else None

        try:
            await c.send_and_recv(store.GetDataObjects(uris={"x": "eml:///witsml21.Well(99999999-9999-4999-8999-999999999999)"}, format="xml"))
            result["missing_object"] = "no error raised"
        except pyetp.ETPError as e:
            result["missing_object"] = f"ETPError code {e.code}: {e.message}"
    result["closed_cleanly"] = True
    print(json.dumps(result, indent=1))

asyncio.run(main())
