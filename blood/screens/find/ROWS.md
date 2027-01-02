# Rows

| Row (docs/A section 3, docs/C) | State | What is missing |
|---|---|---|
| Search bar | done | |
| Token input + suggestions | done | |
| Filter panel | done | |
| Index progress / reindex prompt | done | Checked by tests and by eye in the whole window; today's made-up helper never builds an index, so the checker has no state of it. |
| Save search as view | done | |
| View editor (in the reader) | done | |
| View results | not ours | The rows of a saved view are loaded by `maillist` (`load.open_view`); the download of a view's attachments stands there too. |
| Explorer view | done | A receiver in copy is not seen: the rows have only `to`. |
| Views page: list | done | |
| Views page: editor | done | |
| Tags | not in this package | |
