# Terms of use and disclaimer

OpenWITSML is developed and maintained by **Dcimal Intelligence Private Limited**, India
(<https://dcimal.in>, info@dcimal.in). This text is what the program shows under **Help → Terms of
use and disclaimer**; `apps/desktop/src/components/HelpPanel.tsx` carries the same clauses, so change
both together. By installing or using OpenWITSML you accept these terms. They apply to the software
as shipped, in every edition and on every platform.

1. **Open-source software, provided as is.** OpenWITSML is free software under the Apache License
   2.0. It is provided "as is" and "as available", without warranty of any kind, express or implied,
   including the implied warranties of merchantability, fitness for a particular purpose, title and
   non-infringement. Dcimal Intelligence Private Limited ("Dcimal") and the OpenWITSML authors do not
   warrant that the software is free of defects, that it will run without interruption, or that it
   will meet your requirements.

2. **No liability.** To the fullest extent permitted by law, neither Dcimal, its directors, employees
   or contractors, nor any author or contributor is liable for any direct, indirect, incidental,
   special, exemplary, consequential or punitive damages arising from the use of, or inability to
   use, this software, however caused and under any theory of liability. This includes, without
   limitation, loss or corruption of data, lost production or non-productive time, cost of
   substitute services, regulatory penalties, and any loss arising from decisions taken on data that
   this software displayed, converted or delivered. Where liability cannot be excluded, it is limited
   to the amount you paid for the software, which for the open-source edition is nil.

3. **Not a safety, control or well-control system.** OpenWITSML reads, displays, converts and copies
   drilling data. It does not acquire sensor data, does not control any equipment, and is not
   designed, tested or certified for safety-critical, real-time control or well-control use. The
   electronic drilling recorder (EDR), MWD and mud-logging systems remain the systems of record.
   Never rely on this software alone for kick detection, pressure management, or any decision
   affecting the safety of people, the well or the environment.

4. **You own the configuration and the data.** Which curves are copied, under which names and
   units, to which store, is set by the operator. Unit conversion, mnemonic mapping, gap repair and
   data-quality flags are tools, not guarantees: verify what reaches town with the delivery ledger,
   the gap scan and the preview, and check the configuration whenever a rig system, a well or a
   store changes. You are responsible for the accuracy, ownership and lawful use of the data you
   connect, copy and share, and for any permission the data owner requires.

5. **Third-party systems and trademarks.** WITSML stores, EDRs, ETP servers, mud-logging units and
   cloud platforms this software talks to belong to their vendors and are outside Dcimal's control.
   Their availability, behaviour and licence terms are theirs. "WITSML" and "ETP" are trademarks of
   Energistics; other names are trademarks of their owners. OpenWITSML is not affiliated with,
   endorsed by or certified by Energistics or any vendor.

6. **Security and network exposure are yours to manage.** By default the daemon listens on this
   computer only. If you expose it to a network, enable sign-in, protect it with HTTPS and a
   firewall, and give every person their own account with the least role they need. Keep the data
   directory, the key file and store passwords as you would any credential. Dcimal is not
   responsible for access that your configuration allowed.

7. **Privacy.** The software sends nothing to Dcimal. Rig data, store credentials, users and audit
   records stay in the data directory on this computer. The only outbound traffic the software
   starts by itself is the update check against the update feed configured in the installed app; you
   can turn it off. Alert channels (e-mail, webhooks) send only what you configure them to send.

8. **Support, updates and changes.** Dcimal maintains OpenWITSML and may change, update or
   discontinue it at any time without notice. Nothing here obliges Dcimal to provide support, fixes
   or updates; commercial support, deployment and customisation are available separately from
   info@dcimal.in. These terms may be revised with a new release; the version shipped with the
   software applies.

9. **Compliance and law.** You are responsible for using the software in accordance with the laws
   that apply to you, including data-protection, export-control and sanctions rules, and with your
   employer's and the operator's policies. These terms are governed by the laws of India. If any
   clause is held unenforceable, the rest remain in force. The Apache License 2.0 governs the
   software itself; where the two differ, the License prevails for copying, modification and
   redistribution.

*This text was drafted for a free, open-source engineering tool and is not legal advice. Have it
reviewed by counsel before relying on it in a contract or a tender.*
