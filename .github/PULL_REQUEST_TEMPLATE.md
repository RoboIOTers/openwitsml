**What this changes and why**

**How it was verified**
- [ ] `pnpm build && pnpm -r typecheck && pnpm -r test` pass
- [ ] Run against a store (which one?), if it touches the protocol, the sync engine or WITS0
- [ ] Docs updated (`docs/*.md`, README roadmap, CHANGELOG)

**Store quirks**: if this works around a vendor's behaviour, the fixture and test are named after the vendor.
