import { useEffect, useState } from 'react';
import { api } from '../api';

/** The company behind OpenWITSML. One place, so the About section, the tray and the docs agree. */
export const PUBLISHER = {
  creator: 'Imranul Haque Noor',
  name: 'Dcimal Intelligence Private Limited',
  short: 'Dcimal Intelligence',
  email: 'info@dcimal.in',
  web: 'https://dcimal.in',
  source: 'https://github.com/RoboIOTers/openwitsml',
  licence: 'Apache License 2.0',
  since: 2026,
};

/**
 * The clauses shown under "Terms of use and disclaimer". They repeat, in plain words, what the Apache
 * License already says (no warranty, no liability) and add what matters on a rig: this is a client, not
 * the system of record, and the operator owns the configuration, the network and the decisions.
 * `docs/DISCLAIMER.md` carries the same text; change both together.
 */
export const DISCLAIMER: Array<{ title: string; text: string }> = [
  {
    title: 'Open-source software, provided as is',
    text: `OpenWITSML is free software under the ${PUBLISHER.licence}. It is provided "as is" and "as available", without warranty of any kind, express or implied, including the implied warranties of merchantability, fitness for a particular purpose, title and non-infringement. ${PUBLISHER.name} ("Dcimal") and the OpenWITSML authors do not warrant that the software is free of defects, that it will run without interruption, or that it will meet your requirements.`,
  },
  {
    title: 'No liability',
    text: `To the fullest extent permitted by law, neither Dcimal, its directors, employees or contractors, nor any author or contributor is liable for any direct, indirect, incidental, special, exemplary, consequential or punitive damages arising from the use of, or inability to use, this software, however caused and under any theory of liability. This includes, without limitation, loss or corruption of data, lost production or non-productive time, cost of substitute services, regulatory penalties, and any loss arising from decisions taken on data that this software displayed, converted or delivered. Where liability cannot be excluded, it is limited to the amount you paid for the software, which for the open-source edition is nil.`,
  },
  {
    title: 'Not a safety, control or well-control system',
    text: `OpenWITSML reads, displays, converts and copies drilling data. It does not acquire sensor data, does not control any equipment, and is not designed, tested or certified for safety-critical, real-time control or well-control use. The electronic drilling recorder (EDR), MWD and mud-logging systems remain the systems of record. Never rely on this software alone for kick detection, pressure management, or any decision affecting the safety of people, the well or the environment.`,
  },
  {
    title: 'You own the configuration and the data',
    text: `Which curves are copied, under which names and units, to which store, is set by the operator. Unit conversion, mnemonic mapping, gap repair and data-quality flags are tools, not guarantees: verify what reaches town with the delivery ledger, the gap scan and the preview, and check the configuration whenever a rig system, a well or a store changes. You are responsible for the accuracy, ownership and lawful use of the data you connect, copy and share, and for any permission the data owner requires.`,
  },
  {
    title: 'Third-party systems and trademarks',
    text: `WITSML stores, EDRs, ETP servers, mud-logging units and cloud platforms this software talks to belong to their vendors and are outside Dcimal's control. Their availability, behaviour and licence terms are theirs. "WITSML" and "ETP" are trademarks of Energistics; other names are trademarks of their owners. OpenWITSML is not affiliated with, endorsed by or certified by Energistics or any vendor.`,
  },
  {
    title: 'Security and network exposure are yours to manage',
    text: `By default the daemon listens on this computer only. If you expose it to a network, enable sign-in, protect it with HTTPS and a firewall, and give every person their own account with the least role they need. Keep the data directory, the key file and store passwords as you would any credential. Dcimal is not responsible for access that your configuration allowed.`,
  },
  {
    title: 'Privacy',
    text: `The software sends nothing to Dcimal. Rig data, store credentials, users and audit records stay in the data directory on this computer. The only outbound traffic the software starts by itself is the update check against the update feed configured in the installed app; you can turn it off. Alert channels (e-mail, webhooks) send only what you configure them to send.`,
  },
  {
    title: 'Support, updates and changes',
    text: `Dcimal maintains OpenWITSML and may change, update or discontinue it at any time without notice. Nothing here obliges Dcimal to provide support, fixes or updates; commercial support, deployment and customisation are available separately from ${PUBLISHER.email}. These terms may be revised with a new release; the version shipped with the software applies.`,
  },
  {
    title: 'Compliance and law',
    text: `You are responsible for using the software in accordance with the laws that apply to you, including data-protection, export-control and sanctions rules, and with your employer's and the operator's policies. These terms are governed by the laws of India. If any clause is held unenforceable, the rest remain in force. The Apache License 2.0 governs the software itself; where the two differ, the License prevails for copying, modification and redistribution.`,
  },
];

const GUIDE: Array<{ title: string; steps: string[] }> = [
  {
    title: 'Connect to a store',
    steps: [
      'Browse → + Add (under Stores): name, the WITSML SOAP URL (…/WitsmlStore.svc or …/witsml), user name and password. Add the ETP URL too when the store has one: Follow live then takes pushed rows instead of polling.',
      'Test shows the store\'s version (1.3.1.1 / 1.4.1.1), vendor and limits. Passwords are sealed on this PC and never shown again.',
    ],
  },
  {
    title: 'Browse and inspect',
    steps: [
      'Select a store: the Wells pane fills. Active only hides finished wells. Expand a well, a wellbore, then pick a log, a survey or a mud log.',
      'Browse: time and depth logs as canvas tracks or a table, Follow live, LAS and CSV export, curve presets. A unit picker under each table column shows that column converted; the store keeps its units.',
      'The Curves table lists mnemonic, unit, type and range; when a sync job carries the log, the Sent, In town as and Town unit columns change what town receives.',
    ],
  },
  {
    title: 'Replicate rig data to town',
    steps: [
      'Sync → + New job: the rig store, well and wellbore as source; the town store with the well and wellbore uids and names it should get. Load logs & curves, then choose the time log, depth log, survey and mud log to carry.',
      'Per curve: target mnemonic and unit (values are converted), or let the Company dictionary rename and re-unit everything you do not set by hand. Preview dry-runs the mapping before anything is written.',
      'Start the job. Monitor shows rows written, lag and the last error per target; Repair… refills a window; the delivery ledger proves what reached town, day by day.',
    ],
  },
  {
    title: 'WITS0 in and out',
    steps: [
      'WITS0 → + New feed: how the sender reaches this PC (TCP, UDP or a COM port) and the store, well and wellbore the rows go to. The channel table names each WITS item and its unit; a sender unit converts values the sender has in another unit.',
      'Rows wait in a spool while the store is down and are written in order when it is back. An output sends any time log back out as WITS0.',
    ],
  },
  {
    title: 'Keep it running',
    steps: [
      'Closing the window hides the app to the tray; sync keeps running. Quit in the tray menu stops it. Start with Windows brings it up at sign-in.',
      'For 24/7 operation regardless of who is signed in, install the Windows service (tools/install-service.ps1, needs administrator rights). The app is then a window onto the service.',
      'Alerts: a job failing, lagging or stale, a feed gone silent, or a data-quality flag can go to e-mail or a webhook (Monitor → Alert settings).',
    ],
  },
  {
    title: 'People and access',
    steps: [
      'Settings → Users and sign-in: create the first admin to require sign-in. Roles are viewer (look), operator (start and stop), editor (change stores, jobs, feeds, dictionaries) and admin (users, connections, alert settings).',
      'Audit lists every write to a store, every job and feed change, and every sign-in, with the document that was sent.',
    ],
  },
];

export function HelpPanel() {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    api
      .health()
      .then((h) => setVersion(h.version))
      .catch(() => setVersion(null));
  }, []);
  return (
    <div className="help">
      <nav className="help-nav small">
        <a href="#help-guide">User guide</a> · <a href="#help-about">About</a> · <a href="#help-terms">Terms of use and disclaimer</a> ·{' '}
        <a href="/tutorial.html" target="_blank" rel="noreferrer">
          Full tutorial (opens in a new window)
        </a>
      </nav>

      <h2 id="help-guide">User guide</h2>
      <p className="muted">The whole program in six steps. The full tutorial, with pictures and a chapter per role, is one click above.</p>
      {GUIDE.map((g) => (
        <section key={g.title} className="help-section">
          <h3>{g.title}</h3>
          <ol>
            {g.steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </section>
      ))}

      <h2 id="help-about">About OpenWITSML</h2>
      <dl className="compact">
        <dt>Version</dt>
        <dd className="mono">{version ?? '—'}</dd>
        <dt>What it is</dt>
        <dd>An open-source, vendor-neutral WITSML client for the rig: browse any WITSML 1.3.1.1 or 1.4.1.1 store, view and stream logs, replicate rig data to town with the names and units town wants, convert WITS0 feeds, and raise an alert when the copy falls behind.</dd>
        <dt>Created by</dt>
        <dd><b>{PUBLISHER.creator}</b></dd>
        <dt>Developed by</dt>
        <dd>
          <b>{PUBLISHER.name}</b>, India · <a href={PUBLISHER.web}>{PUBLISHER.web.replace('https://', '')}</a> · <a href={`mailto:${PUBLISHER.email}`}>{PUBLISHER.email}</a>
        </dd>
        <dt>Licence</dt>
        <dd>
          {PUBLISHER.licence}. Copyright © {PUBLISHER.since} {PUBLISHER.name} and the OpenWITSML authors. Source: <a href={PUBLISHER.source}>{PUBLISHER.source.replace('https://', '')}</a>
        </dd>
        <dt>Third-party notices</dt>
        <dd>
          WITSML 1.3.1.1 and 1.4.1.1 schema tables are derived from the Energistics data schemas under the Energistics Product License Agreement; the ETP 1.2 protocol file is Energistics' own, redistributed unchanged (Apache 2.0). Built on Node.js, Fastify, React, Tauri and the packages listed in the repository's NOTICE file. "WITSML" and "ETP" are
          trademarks of Energistics; other names belong to their owners.
        </dd>
        <dt>Support</dt>
        <dd>
          Issues and questions: the repository's issue tracker, or <a href={`mailto:${PUBLISHER.email}`}>{PUBLISHER.email}</a> for deployment, customisation and commercial support.
        </dd>
      </dl>

      <h2 id="help-terms">Terms of use and disclaimer</h2>
      <p className="muted">By installing or using OpenWITSML you accept these terms. They apply to the software as shipped, in every edition and on every platform.</p>
      {DISCLAIMER.map((c, i) => (
        <section key={c.title} className="help-section">
          <h3>
            {i + 1}. {c.title}
          </h3>
          <p>{c.text}</p>
        </section>
      ))}
      <p className="muted small">
        © {PUBLISHER.since} {PUBLISHER.name}. OpenWITSML is distributed under the {PUBLISHER.licence}; see the LICENSE and NOTICE files that come with the source.
      </p>
    </div>
  );
}
