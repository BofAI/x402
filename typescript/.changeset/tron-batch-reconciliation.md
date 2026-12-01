---
"@bankofai/x402-tron": patch
---

Bind TRON batch settlement reconciliation to the original payment and coordinate
channel writes so they preserve the highest recorded authorization. Manual
response helpers now need the original payment payload to update local state.
Cooperative refunds require explicit receiver authorization.
