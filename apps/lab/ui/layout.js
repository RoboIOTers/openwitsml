// The picture both lab screens show: what is running on this PC and how the pieces connect.
// It asks the program for /api/layout every few seconds and redraws; lab.js must be loaded first.
(() => {
  const W = 290;
  const H = 98;
  const ICONS = {
    rig: 'M12 2 4 22M12 2l8 20M12 2v20M7.2 14h9.6M5.6 18.5h12.8M9 8.5h6',
    wits: 'M2 12h4l2-7 4 14 3-10 1.5 3H22',
    store: 'M4 6a8 3 0 0 0 16 0a8 3 0 0 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
    app: 'M3 4h18v12H3zM9 20h6M12 16v4M6.5 12l3-3 2.5 2 4-4',
  };
  // id, column x, row y, icon, title
  const NODES = [
    ['etp', 10, 14, 'rig', 'Rig simulator: ETP 1.2'],
    ['wits', 10, 200, 'wits', 'Rig simulator: WITS0 feed'],
    ['rig', 415, 14, 'store', 'Rig store'],
    ['app', 415, 200, 'app', 'OpenWITSML'],
    ['town', 820, 200, 'store', 'Town store'],
  ];
  // id, path, protocol, what it carries, label x, label y, y of the second line, text-anchor, arrows at both ends
  const EDGES = [
    ['mirror', 'M300 52H409', 'WITSML', 'writes rows', 357, 44, 68, 'middle', false],
    ['live', 'M300 90C372 90 344 234 409 234', 'ETP 1.2', 'live rows', 372, 152, 166, 'start', false],
    ['feed', 'M300 262H409', 'WITS0', 'raw items', 357, 254, 278, 'middle', false],
    ['browse', 'M560 118V194', 'WITSML and ETP 1.1', 'browse, edit, WITS0 rows in', 572, 153, 167, 'start', true],
    ['sync', 'M705 249H814', 'WITSML', 'sync jobs', 762, 241, 265, 'middle', false],
  ];

  const node = ([id, x, y, icon, title]) => `
    <g class="lx-node" id="lx-n-${id}" transform="translate(${x} ${y})">
      <rect class="lx-box" width="${W}" height="${H}" rx="10"/>
      <path class="lx-icon" transform="translate(14 12) scale(1.25)" d="${ICONS[icon]}"/>
      <text class="lx-title" x="54" y="27">${title}</text>
      <circle class="lx-pulse" cx="60" cy="42" r="5"/><circle class="lx-dot" cx="60" cy="42" r="5"/>
      <text class="lx-state" x="71" y="46"></text>
      <text class="lx-line" x="14" y="70"></text>
      <text class="lx-line" x="14" y="87"></text>
    </g>`;
  const edge = ([id, d, protocol, carries, lx, ly, ly2, anchor, both]) => `
    <g class="lx-edge${both ? ' lx-both' : ''}" id="lx-e-${id}">
      <path d="${d}"/>
      <text x="${lx}" y="${ly}" text-anchor="${anchor}">${protocol}</text>
      <text class="lx-sub" x="${lx}" y="${ly2}" text-anchor="${anchor}">${carries}</text>
    </g>`;
  const marker = (id) => `<marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1 9 5 1 9z"/></marker>`;

  function build(host) {
    host.innerHTML = `
      <h2>What is running on this PC <span class="pill busy" id="lx-count">Checking…</span></h2>
      <div class="lx-scroll">
        <svg class="lx" viewBox="0 0 1120 312" role="img" aria-labelledby="lx-desc">
          <desc id="lx-desc">Checking what is running.</desc>
          <defs>${marker('lx-arr-on')}${marker('lx-arr-off')}</defs>
          ${EDGES.map(edge).join('')}
          ${NODES.map(node).join('')}
          <g class="lx-legend" transform="translate(820 14)">
            <circle class="lx-k-on" cx="20" cy="18" r="5"/><text x="34" y="22">running</text>
            <circle class="lx-k-warn" cx="20" cy="42" r="5"/><text x="34" y="46">installed, not answering</text>
            <circle class="lx-k-off" cx="20" cy="66" r="5"/><text x="34" y="70">not running or not installed</text>
            <path class="lx-k-flow" d="M10 90h20"/><text x="38" y="94">moving line: both ends are up</text>
          </g>
        </svg>
      </div>
      <p class="muted small">Each line is named after the protocol it uses. A moving line means both ends are running and can reach each other; connections and sync jobs are still made inside OpenWITSML. WITS0 cannot go into a store by itself: OpenWITSML turns it into curves and writes those in over WITSML. Click an address to copy it.</p>`;
    host.addEventListener('click', async (ev) => {
      const t = ev.target.closest('.lx-copy');
      if (!t) return;
      try {
        await navigator.clipboard.writeText(t.dataset.copy);
        toast(`Copied ${t.dataset.copy}`);
      } catch {
        toast(t.dataset.copy);
      }
    });
  }

  /** state: 'on' | 'warn' | 'off'; lines: up to two of 'text' or { copy: 'address' } */
  function setNode(id, state, label, lines) {
    const g = document.getElementById(`lx-n-${id}`);
    g.setAttribute('class', `lx-node lx-${state}`);
    g.querySelector('.lx-state').textContent = label;
    g.querySelectorAll('.lx-line').forEach((t, i) => {
      const line = lines[i];
      const copy = line && typeof line === 'object' ? line.copy : null;
      t.textContent = copy ?? line ?? '';
      t.setAttribute('class', copy ? 'lx-line lx-copy' : 'lx-line');
      if (copy) t.dataset.copy = copy;
      else delete t.dataset.copy;
    });
  }
  const setEdge = (id, on) => document.getElementById(`lx-e-${id}`).classList.toggle('lx-on', Boolean(on));

  function storeNode(id, s, absentHint) {
    if (s.state === 'running') setNode(id, 'on', 'Running', [{ copy: s.soapUrl }, { copy: s.etpUrl }]);
    else if (s.state === 'stopped') setNode(id, 'warn', 'Installed, not answering', ['Start it in the Practice Store']);
    else setNode(id, 'off', 'Not installed', [absentHint]);
  }

  function draw(p) {
    const { etp, wits, rig, town, app } = p;
    if (etp.running) setNode('etp', 'on', 'Running', [{ copy: etp.url }, `well ${etp.well}${etp.mirror ? ', also written to a store' : ''}`]);
    else setNode('etp', 'off', 'Not running', ['Press Start the rig in the Rig Simulator']);

    if (wits.running) {
      if (wits.mode === 'server') setNode('wits', 'on', 'Running', [{ copy: wits.address }, 'OpenWITSML connects to this (TCP)']);
      else setNode('wits', 'on', 'Running', [`sends to ${wits.address} (${wits.mode === 'udp' ? 'UDP' : 'TCP'})`, 'OpenWITSML must be listening there']);
    } else setNode('wits', 'off', 'Not running', ['Press Start the feed in the Rig Simulator']);

    storeNode('rig', rig, 'Install it in the Practice Store');
    storeNode('town', town, 'Optional: add it in the Practice Store');

    if (app.running) setNode('app', 'on', 'Running', [`version ${app.version ?? '?'}`, 'Add the addresses shown here as a connection']);
    else setNode('app', 'off', 'Not running', ['Start OpenWITSML from the Start menu']);

    const rigUp = rig.state === 'running';
    const townUp = town.state === 'running';
    setEdge('mirror', etp.running && etp.mirror && rigUp);
    setEdge('live', etp.running && app.running);
    setEdge('feed', wits.running && app.running);
    setEdge('browse', rigUp && app.running);
    setEdge('sync', townUp && app.running);

    const parts = [
      ['the ETP 1.2 rig', etp.running],
      ['the WITS0 feed', wits.running],
      ['the rig store', rigUp],
      ['the town store', townUp],
      ['OpenWITSML', app.running],
    ];
    const up = parts.filter(([, on]) => on).map(([n]) => n);
    const pill = document.getElementById('lx-count');
    pill.textContent = `${up.length} of ${parts.length} running`;
    // Some pieces off is normal on a practice PC, not a warning: quiet unless everything is up.
    pill.className = `pill ${up.length === parts.length ? 'ok' : ''}`;
    document.getElementById('lx-desc').textContent = up.length ? `Running: ${up.join(', ')}.` : 'Nothing is running.';
  }

  async function tick() {
    try {
      draw(await api('GET', '/api/layout'));
    } catch {
      /* the next tick tries again */
    }
    setTimeout(tick, 3000);
  }

  const host = document.getElementById('layout');
  if (host) {
    build(host);
    tick();
  }
})();
