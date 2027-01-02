//! Uses of tables and views, across files and under the names that migrations
//! give them.

use rustc_hash::{FxHashMap, FxHashSet};

use super::paths::folder;
use super::references::{Aim, Found, Key, RawEdge, RawOpen};
use super::spaces::Resolver;
use super::{EdgeKind, Evidence, OpenReason};
use crate::facts::Place;
use crate::sql::{SqlFacts, SqlKind};

/// A table is renamed this often at most.
const RENAME_LIMIT: usize = 16;

struct Table<'s> {
    number: u32,
    file: u32,
    folder: &'s str,
}

/// Gives the edges of all SQL files.
pub(crate) fn read<'s>(resolver: &Resolver<'s>) -> Found<'s> {
    let index = &resolver.index;
    let mut out = Found::default();
    let mut files: Vec<(u32, u32, &SqlFacts)> = Vec::new();
    let mut tables: FxHashMap<String, Vec<Table<'_>>> = FxHashMap::default();
    // New name to the old ones, with the folder that says so.
    let mut renames: FxHashMap<String, Vec<(String, &str)>> = FxHashMap::default();
    let mut count = 0;
    for file in 0..index.files.len() as u32 {
        let Some(sql) = index.facts(file).and_then(|facts| facts.sql.as_ref()) else {
            continue;
        };
        let folder = folder(index.path(file));
        for (at, object) in (count..).zip(&sql.objects) {
            if matches!(object.sql_kind, SqlKind::Table | SqlKind::View) {
                let named = tables.entry(object.name.to_lowercase()).or_default();
                named.push(Table {
                    number: at,
                    file,
                    folder,
                });
            }
        }
        for one in &sql.renames {
            let old = (one.from.to_lowercase(), folder);
            renames.entry(one.to.to_lowercase()).or_default().push(old);
        }
        files.push((file, count, sql));
        count += sql.objects.len() as u32;
    }
    for (new, old) in &renames {
        for (old, folder) in old {
            let same = tables.get(old).into_iter().flatten();
            for table in same.filter(|table| table.folder == *folder) {
                let alias = (Aim::Object(table.number), new.clone().into());
                out.aliases.push(alias);
            }
        }
    }
    for (file, first, sql) in files {
        let here = folder(index.path(file));
        let mut known: FxHashMap<Key<'s>, usize> = FxHashMap::default();
        for one in &sql.references {
            let source = one
                .source
                .map_or(Aim::File(file), |at| Aim::Object(first + at));
            let name = one.target.to_lowercase();
            let kind = if one.queries {
                EdgeKind::Queries
            } else {
                EdgeKind::Accesses
            };
            let place = Place {
                line: one.line,
                ..Place::default()
            };
            let (found, evidence) = find(&tables, &renames, file, here, &name);
            if let [target] = found.as_slice() {
                out.edges.push(RawEdge {
                    source,
                    target: Aim::Object(*target),
                    kind,
                    evidence,
                    places: 1,
                    file,
                    place,
                });
                continue;
            }
            if found.is_empty() {
                continue;
            }
            let key = Key {
                source,
                name: name.into(),
                relation: kind,
                reason: OpenReason::ManySymbols,
                is_plain: true,
            };
            let at = *known.entry(key.clone()).or_insert(out.open.len());
            if let Some(open) = out.open.get_mut(at) {
                open.places += 1;
                continue;
            }
            out.open.push(RawOpen {
                key,
                candidates: Some(found.into_iter().map(Aim::Object).collect()),
                places: 1,
                file,
                place,
            });
        }
    }
    out
}

/// Tables that a name means in a file: one of this file, then one of the files
/// beside it, as those of a list of migrations, then any.
fn find(
    tables: &FxHashMap<String, Vec<Table<'_>>>,
    renames: &FxHashMap<String, Vec<(String, &str)>>,
    file: u32,
    here: &str,
    name: &str,
) -> (Vec<u32>, Evidence) {
    let all = |name: &str| tables.get(name).into_iter().flatten();
    let numbers = |list: Vec<&Table<'_>>| list.into_iter().map(|one| one.number).collect();
    let own: Vec<&Table<'_>> = all(name).filter(|one| one.file == file).collect();
    if !own.is_empty() {
        return (numbers(own), Evidence::SameFile);
    }
    let near: Vec<&Table<'_>> = all(name).filter(|one| one.folder == here).collect();
    if !near.is_empty() {
        return (numbers(near), Evidence::OtherFile);
    }
    // Older names of it, in the same folder.
    let (mut open, mut seen) = (vec![name], FxHashSet::default());
    while let Some(name) = open.pop() {
        if seen.len() > RENAME_LIMIT || !seen.insert(name) {
            continue;
        }
        let old = renames.get(name).into_iter().flatten();
        let old = old.filter(|(_, folder)| *folder == here);
        let old: Vec<&str> = old.map(|(old, _)| old.as_str()).collect();
        let near: Vec<&Table<'_>> = old
            .iter()
            .flat_map(|old| all(old))
            .filter(|one| one.folder == here)
            .collect();
        if !near.is_empty() {
            let is_own = near.iter().all(|one| one.file == file);
            let evidence = if is_own {
                Evidence::SameFile
            } else {
                Evidence::OtherFile
            };
            return (numbers(near), evidence);
        }
        open.extend(old);
    }
    (numbers(all(name).collect()), Evidence::OtherFile)
}
