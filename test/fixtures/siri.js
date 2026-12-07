// Génère une réponse SIRI Lite factice mais réaliste (RER A + Métro 1, deux sens).
import fs from 'node:fs';
const { rer, m1 } = JSON.parse(fs.readFileSync(new URL('./stations.json', import.meta.url)));
const iso = (t) => new Date(t * 1000).toISOString();
const wrap = (v) => ({ value: v });
export function makeSiri(now) {
  const vjs = [];
  const lines = [['C01742', rer, 240, 150, 45], ['C01371', m1, 120, 80, 25]];
  for (const [lid, st, headway, run, dwell] of lines) for (const dir of [0, 1]) {
    const seq = dir ? [...st].reverse() : st;
    const base = Math.floor(now / headway) * headway;
    for (let start = base - 3600; start < base + 1800; start += headway) {
      const delay = (start / headway) % 5 === 0 ? 180 : 0;
      const calls = seq.map((s, i) => {
        const arr = start + i * (run + dwell) + delay, dep = arr + dwell;
        return { s, arr, dep, aArr: arr - delay, aDep: dep - delay };
      });
      const rec = calls.filter((c) => c.dep < now), est = calls.filter((c) => c.dep >= now);
      if (!est.length) continue;
      const mk = (c) => ({ StopPointRef: wrap(`STIF:StopPoint:Q:${c.s[0]}:`), StopPointName: [wrap(c.s[1])],
        AimedArrivalTime: iso(c.aArr), ExpectedArrivalTime: iso(c.arr), AimedDepartureTime: iso(c.aDep), ExpectedDepartureTime: iso(c.dep) });
      vjs.push({ LineRef: wrap(`STIF:Line::${lid}:`), DatedVehicleJourneyRef: wrap(`${lid}-${dir}-${start}`),
        DestinationName: [wrap(seq.at(-1)[1])],
        RecordedCalls: { RecordedCall: rec.slice(-1).map(mk) }, EstimatedCalls: { EstimatedCall: est.map(mk) } });
    }
  }
  return { Siri: { ServiceDelivery: { EstimatedTimetableDelivery: [{ EstimatedJourneyVersionFrame: [{ EstimatedVehicleJourney: vjs }] }] } } };
}
