---
id: t16532-edited-pr-description
tasks: [T16532]
kind: fix
summary: 'A Closes: line added to a pull request after its merge now counts. The merge sweep and cleo verify judged a cached copy of the description and refused the criterion although cleo review check said ready; when the cached copy does not link the task, they now read the pull request again from GitHub. If GitHub cannot be read, the refusal of the cached copy stands and says so. The refusal for a criterion that names no file also lists the steps that help after a merge.'
---
