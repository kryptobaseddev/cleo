---
id: t16193-free-lead-seat
tasks: [T16193]
kind: fix
summary: 'When the program of the lead has given the seat back or died, cleo resume and cleo session board --lead now say in one sentence that the lead seat is free and give the one call that takes it, mbx_identity with the name and epoch filled in. Before, the board said "You cannot assume the lead role from this read" also then. The sentence never shows while the seat is held or its state is unknown, to a worker, when a STOP, HOLD or standing instruction may forbid a new lead, or when some holds could not be read.'
---
