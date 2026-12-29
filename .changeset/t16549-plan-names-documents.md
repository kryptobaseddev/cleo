---
id: t16549-plan-names-documents
tasks: [T16549, T16529]
kind: fix
summary: '`cleo done <id> --plan` on a task without a code change now names the documents attached to it, which criteria they can prove and what is missing, and no longer also says that none exists. It names both ways to declare such a task, a gate profile and `--kind research`, with what each needs; a task whose own record names code is told why neither applies. Creating a research or spike task says what closing it will need, with the headings of the document. `cleo docs schema` lists the required headings of every kind, and `cleo docs query --output table` shows the slug of a document without a title.'
---
