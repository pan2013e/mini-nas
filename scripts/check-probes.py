"""Pure policy tests; no network accesses or installed agents required."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"host"))
from probes import leaves, summarize

def sample(name, status):
    return {"node":name,"probe":{"status":status}}

assert leaves({"a":{"selected":"b"},"b":{"selected":"a"},"c":{"selected":"DIRECT"},"d":{"selected":"node"}})==["node"]
for total in range(40):
    for down in range(total+1):
        groups={i:sample("node"+str(i),"error" if i<down else "up") for i in range(total)}
        if total:
            groups.update({"alias"+str(i):groups[0] for i in range(15)})
        groups.update(direct=sample("DIRECT","down"),blocked=sample("REJECT","blocked"),unknown=sample(None,"unknown"))
        result=summarize(groups)
        assert result["total"]==total and result["failed"]==down
        assert result["alert"]==(down>=3 and 3*down>=total)
assert summarize({"one":sample("node","error")},minimum=1,fraction=0.5)["alert"]
print("Probe deduplication and thresholds passed")
