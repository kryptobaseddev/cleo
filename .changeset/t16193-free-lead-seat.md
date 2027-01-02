---
id: t16193-free-lead-seat
tasks: [T16193]
kind: fix
summary: 'When the program of the lead has given the seat back or died, cleo resume and cleo session board --lead now say in one sentence that the lead seat is free and give the one call that takes it, mbx_identity with the name and epoch filled in. Before, the board said "You cannot assume the lead role from this read" also then. The sentence shows only when the signed AgentMBX lead mode (balanced or yolo) accepts that call. It never shows while the seat is held or its state is unknown, to a worker, while any STOP or HOLD of the project stands, when another instruction, the saved action or a blocker names the lead or the seat, or when some holds could not be read. The startup hook no longer says "No transfer" behind it.'
---
