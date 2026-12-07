// export.js - body of an async function run inside the headless client by
//   node scripts/eda.js run --dir <project> --file export.js --pcb
// Asks the client for the manufacturing files (Gerber zip, BOM, pick-and-place)
// with the editor's one-click defaults and returns them base64-encoded, so the
// caller writes them to disk itself (no SYS_FileSystem write outside the
// client's project roots).
const toB64 = async (file) => {
  if (!file) return null;
  let bytes;
  if (file.arrayBuffer) {
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    const url = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
    return { name: file.name, b64: url.split(',')[1] || '' };
  }
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return { name: file.name, size: bytes.length, b64: btoa(s) };
};
const base = (__args && __args.base) || 'LiPo-555-Breathing-LED';
const out = {};
// PCB_ManufactureData works on the *current* PCB: open and wait for it first.
const pcbDocs = await pcbsOf();
const tab = await eda.dmt_EditorControl.openDocument(pcbDocs[0].uuid);
try { out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000); } catch (e) { out.readyErr = String((e && e.message) || e); }
const tryGet = async (key, fn) => {
  try { out[key] = await toB64(await fn()); }
  catch (e) { out[key] = { error: String((e && e.message) || e) }; }
};
await tryGet('gerber', () => eda.pcb_ManufactureData.getGerberFile(`Gerber_${base}`));
await tryGet('bom', () => eda.pcb_ManufactureData.getBomFile(`BOM_${base}`, 'xlsx'));
await tryGet('pnp', () => eda.pcb_ManufactureData.getPickAndPlaceFile(`PickAndPlace_${base}`, 'xlsx', 'mm'));
return out;
