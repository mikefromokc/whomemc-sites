// Export Apple Notes and Apple Reminders to a JSON file that notes.whomemc.com can import
// (Settings → Import Apple Notes / Reminders file…).
//
// Run on the Mac (macOS asks once to let Terminal control Notes and Reminders):
//   osascript -l JavaScript export-apple.js > ~/Desktop/apple-export.json
// Options (environment variables):
//   SKIP_NOTES=1        only export reminders
//   SKIP_REMINDERS=1    only export notes
//   WITH_COMPLETED=1    also export completed reminders (from the last 30 days)
//
// Locked notes and attachments are skipped (attachments show up as "[image]").
ObjC.import('Foundation');
function env(k) { const v = $.NSProcessInfo.processInfo.environment.objectForKey(k); return v ? ObjC.unwrap(v) : ''; }
const iso = (d) => (d ? new Date(d).toISOString() : null);
const out = { exported: new Date().toISOString(), folders: [] };
const byName = {};
function folder(name) {
  if (!byName[name]) { byName[name] = { name, notes: [], reminders: [] }; out.folders.push(byName[name]); }
  return byName[name];
}

if (!env('SKIP_NOTES')) {
  const Notes = Application('Notes');
  const seen = {};
  for (const f of Notes.folders()) {
    let fname, fid;
    try { fname = f.name(); fid = f.id(); } catch (e) { continue; }
    if (seen[fid] || /^recently deleted$/i.test(fname)) continue;
    seen[fid] = true;
    const notes = f.notes;
    let names = [], bodies = [], created = [], modified = [], locked = [];
    try {
      names = notes.name(); created = notes.creationDate(); modified = notes.modificationDate();
      try { locked = notes.passwordProtected(); } catch (e) { locked = names.map(() => false); }
    } catch (e) { continue; }
    for (let i = 0; i < names.length; i++) {
      if (locked[i]) continue;
      let html = '';
      try { html = notes[i].body(); } catch (e) { continue; }
      html = html.replace(/src="data:[^"]*"/g, 'src=""'); // drop embedded images to keep the file small
      folder(fname).notes.push({ title: names[i], html, created: iso(created[i]), updated: iso(modified[i]) });
    }
  }
}

if (!env('SKIP_REMINDERS')) {
  const R = Application('Reminders');
  const withDone = !!env('WITH_COMPLETED');
  const cutoff = Date.now() - 30 * 864e5;
  const pri = (p) => (p >= 1 && p <= 4 ? 3 : p === 5 ? 2 : p >= 6 ? 1 : 0); // Apple: 1 high, 5 medium, 9 low
  for (const list of R.lists()) {
    const lname = list.name();
    const rs = list.reminders;
    const names = rs.name(), bodies = rs.body(), due = rs.dueDate(), allDay = rs.allDayDueDate(), done = rs.completed(),
      doneAt = rs.completionDate(), flagged = rs.flagged(), prio = rs.priority(), created = rs.creationDate();
    for (let i = 0; i < names.length; i++) {
      if (done[i] && !(withDone && doneAt[i] && new Date(doneAt[i]).getTime() > cutoff)) continue;
      const d = due[i] || allDay[i];
      let dueIso = iso(d), isAllDay = false;
      if (!due[i] && allDay[i]) { const x = new Date(allDay[i]); x.setHours(9, 0, 0, 0); dueIso = x.toISOString(); isAllDay = true; }
      folder(lname).reminders.push({ title: names[i], notes: bodies[i] || '', due: dueIso, all_day: isAllDay, done: !!done[i], done_at: iso(doneAt[i]),
        flagged: !!flagged[i], priority: pri(prio[i]), created: iso(created[i]) });
    }
  }
}

JSON.stringify(out);
