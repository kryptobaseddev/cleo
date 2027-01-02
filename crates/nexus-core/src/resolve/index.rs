//! Tables over all files: names, symbols by name, and the members of types.

use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::facts::{FileFacts, NameId, Symbol, SymbolKind};
use crate::{ScanResult, ScannedFile};

/// Marks a number that points to nothing.
pub(crate) const NONE: u32 = u32::MAX;

/// Languages that can use each other's names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum Group {
    JavaScript,
    Python,
    Go,
    Rust,
    Java,
    C,
    Ruby,
    Sql,
    Other,
}

impl Group {
    pub(crate) fn of(language: Option<&str>) -> Self {
        match language {
            Some("typescript" | "javascript") => Self::JavaScript,
            Some("python") => Self::Python,
            Some("go") => Self::Go,
            Some("rust") => Self::Rust,
            Some("java") => Self::Java,
            Some("c" | "cpp") => Self::C,
            Some("ruby") => Self::Ruby,
            Some("sql") => Self::Sql,
            _ => Self::Other,
        }
    }
}

/// Values by two numbers, in one sorted list: small, and the same for every
/// number of threads.
#[derive(Default)]
pub(crate) struct Pairs(Vec<(u32, u32, u32)>);

impl Pairs {
    pub(crate) fn new(mut list: Vec<(u32, u32, u32)>) -> Self {
        list.par_sort_unstable();
        list.dedup();
        Self(list)
    }

    pub(crate) fn get(&self, one: u32, two: u32) -> impl Iterator<Item = u32> {
        let from = self.0.partition_point(|row| (row.0, row.1) < (one, two));
        self.0[from..]
            .iter()
            .take_while(move |row| (row.0, row.1) == (one, two))
            .map(|row| row.2)
    }

    pub(crate) fn list(&self, one: u32, two: u32) -> Vec<u32> {
        self.get(one, two).collect()
    }

    pub(crate) fn has(&self, one: u32, two: u32) -> bool {
        self.get(one, two).next().is_some()
    }

    /// Second number and value of every row with this first number.
    pub(crate) fn of(&self, one: u32) -> impl Iterator<Item = (u32, u32)> {
        let from = self.0.partition_point(|row| row.0 < one);
        self.0[from..]
            .iter()
            .take_while(move |row| row.0 == one)
            .map(|row| (row.1, row.2))
    }
}

/// All files as one numbered list of symbols. Symbols are numbered through all
/// files; names that some file declares, gives or takes have one number too.
pub(crate) struct Index<'s> {
    pub(crate) files: &'s [ScannedFile],
    pub(crate) groups: Vec<Group>,
    /// Number of the first symbol of each file.
    base: Vec<u32>,
    pub(crate) symbols: Vec<&'s Symbol>,
    file_of: Vec<u32>,
    /// Number of the name of each symbol.
    name_of: Vec<u32>,
    names: FxHashMap<&'s str, u32>,
    texts: Vec<&'s str>,
    /// Number of each name of a file, by its number in the file.
    known: Vec<Vec<u32>>,
    by_path: FxHashMap<&'s str, u32>,
    links: FxHashMap<&'s str, &'s str>,
    /// Owner of each symbol, also when it stands in another file.
    pub(crate) owners: Vec<u32>,
    /// File and name to the symbols of its top level.
    pub(crate) top: Pairs,
    /// Owner and name to symbols.
    pub(crate) members: Pairs,
    /// Language group and name to symbols.
    pub(crate) named: Pairs,
    /// The same without members of types: what a name alone can mean.
    pub(crate) free: Pairs,
    /// Functions in objects, by file, owner and path: `auth.hooks.run`.
    parts: FxHashMap<(u32, u32, &'s str), u32>,
    /// Paths that lead to such a function: `auth.hooks`.
    objects: FxHashSet<(u32, u32, &'s str)>,
    /// File and name to the place in its list of exports.
    pub(crate) exports: Pairs,
    /// File and local name to the place in its list of imports, for those at
    /// the top of the file.
    pub(crate) import_names: Pairs,
}

impl<'s> Index<'s> {
    pub(crate) fn new(scan: &'s ScanResult) -> Self {
        let files = scan.files.as_slice();
        let mut index = Self {
            files,
            groups: files
                .iter()
                .map(|file| Group::of(file.language.as_deref()))
                .collect(),
            base: Vec::with_capacity(files.len() + 1),
            symbols: Vec::new(),
            file_of: Vec::new(),
            name_of: Vec::new(),
            names: FxHashMap::default(),
            texts: Vec::new(),
            known: Vec::new(),
            by_path: (0..)
                .zip(files)
                .map(|(at, file)| (file.path.as_str(), at))
                .collect(),
            links: FxHashMap::default(),
            owners: Vec::new(),
            top: Pairs::default(),
            members: Pairs::default(),
            named: Pairs::default(),
            free: Pairs::default(),
            parts: FxHashMap::default(),
            objects: FxHashSet::default(),
            exports: Pairs::default(),
            import_names: Pairs::default(),
        };
        for link in &scan.left_out {
            if let Some(target) = &link.target {
                index.links.insert(link.path.as_str(), target.as_str());
            }
        }
        let (mut exports, mut imports) = (Vec::new(), Vec::new());
        for (at, file) in (0..).zip(files) {
            index.base.push(index.symbols.len() as u32);
            let Some(facts) = &file.facts else { continue };
            for symbol in &facts.symbols {
                let name = index.intern(facts.name(symbol.name));
                index.symbols.push(symbol);
                index.file_of.push(at);
                index.name_of.push(name);
            }
            for (number, one) in (0..).zip(&facts.exports) {
                exports.push((at, index.intern(facts.name(one.name)), number));
                one.local.iter().for_each(|name| {
                    index.intern(facts.name(*name));
                });
            }
            for (number, one) in (0..).zip(&facts.imports) {
                one.imported.iter().for_each(|name| {
                    index.intern(facts.name(*name));
                });
                if let Some(local) = one.local {
                    let local = index.intern(facts.name(local));
                    if one.scope.is_none() {
                        imports.push((at, local, number));
                    }
                }
            }
        }
        index.base.push(index.symbols.len() as u32);
        index.exports = Pairs::new(exports);
        index.import_names = Pairs::new(imports);
        let names = &index.names;
        index.known = files
            .par_iter()
            .map(|file| {
                let list = file.facts.iter().flat_map(|facts| &facts.names);
                list.map(|name| names.get(&**name).copied().unwrap_or(NONE))
                    .collect()
            })
            .collect();
        index.add_symbols();
        index
    }

    fn intern(&mut self, text: &'s str) -> u32 {
        let next = self.texts.len() as u32;
        let number = *self.names.entry(text).or_insert(next);
        if number == next {
            self.texts.push(text);
        }
        number
    }

    fn add_symbols(&mut self) {
        let (mut top, mut named) = (Vec::new(), Vec::new());
        for at in 0..self.symbols.len() {
            let symbol = self.symbols[at];
            let (file, name) = (self.file_of[at], self.name_of[at]);
            let owner = symbol
                .owner
                .map_or(NONE, |owner| self.base[file as usize] + owner);
            self.owners.push(owner);
            let part = self.facts(file).map_or("", |facts| facts.name(symbol.part));
            // A dot of a name is escaped, so this one joins two steps.
            let is_in_object = part.contains('.') && symbol.kind != SymbolKind::Impl;
            if is_in_object {
                self.parts.insert((file, owner, part), at as u32);
                for (end, _) in part.match_indices('.') {
                    self.objects.insert((file, owner, &part[..end]));
                }
            } else if owner == NONE && symbol.owner_type.is_none() {
                top.push((file, name, at as u32));
            }
            named.push((self.groups[file as usize] as u32, name, at as u32));
        }
        self.top = Pairs::new(top);
        self.named = Pairs::new(named);
        self.set_owners(&[]);
    }

    /// Takes the owners that were found in other files.
    pub(crate) fn set_owners(&mut self, found: &[(u32, u32)]) {
        for (symbol, owner) in found {
            self.owners[*symbol as usize] = *owner;
        }
        let rows = (0..self.symbols.len() as u32).into_par_iter();
        let rows = rows.filter(|at| self.owners[*at as usize] != NONE);
        let members = rows.map(|at| (self.owners[at as usize], self.name_of(at), at));
        self.members = Pairs::new(members.collect());
        let rows = (0..self.symbols.len() as u32).into_par_iter();
        let free = rows.filter(|at| !self.is_member(*at));
        let free = free.map(|at| (self.group(self.file(at)) as u32, self.name_of(at), at));
        self.free = Pairs::new(free.collect());
    }

    /// Says whether a name alone cannot mean a symbol in another file: it needs a
    /// value or type in front, or stands inside of a function.
    fn is_member(&self, symbol: u32) -> bool {
        let owner = self.owners[symbol as usize];
        let one = self.symbols[symbol as usize];
        let of_enum = |owner: u32| {
            let owner = self.symbols[owner as usize];
            owner.kind == SymbolKind::Enum && self.group(self.file(symbol)) == Group::C
        };
        if owner == NONE {
            one.owner_type.is_some()
                || self.facts(self.file(symbol)).is_some_and(|facts| {
                    one.kind != SymbolKind::Impl && facts.name(one.part).contains('.')
                })
        } else {
            let kind = self.symbols[owner as usize].kind;
            let is_space = matches!(kind, SymbolKind::Namespace | SymbolKind::Module);
            !is_space && !of_enum(owner)
        }
    }

    // ---- files -----------------------------------------------------------

    pub(crate) fn path(&self, file: u32) -> &'s str {
        &self.files[file as usize].path
    }

    pub(crate) fn facts(&self, file: u32) -> Option<&'s FileFacts> {
        self.files[file as usize].facts.as_ref()
    }

    pub(crate) fn group(&self, file: u32) -> Group {
        self.groups[file as usize]
    }

    pub(crate) fn files_of(&self, group: Group) -> impl Iterator<Item = u32> {
        (0..self.files.len() as u32).filter(move |file| self.group(*file) == group)
    }

    /// Finds a file by its path, also through the links of the project.
    pub(crate) fn file_at(&self, path: &str) -> Option<u32> {
        if let Some(file) = self.by_path.get(path) {
            return Some(*file);
        }
        if self.links.is_empty() {
            return None;
        }
        let mut path = path.to_owned();
        // A link can lead to a place below another link, and not for ever.
        for _ in 0..4 {
            path = self.through_link(&path)?;
            if let Some(file) = self.by_path.get(path.as_str()) {
                return Some(*file);
            }
        }
        None
    }

    fn through_link(&self, path: &str) -> Option<String> {
        let ends = path.match_indices('/').map(|(at, _)| at);
        ends.chain([path.len()]).find_map(|end| {
            let target = self.links.get(&path[..end])?;
            let rest = &path[end..];
            let whole = format!("{target}{rest}");
            Some(whole.trim_start_matches('/').to_owned())
        })
    }

    // ---- names -----------------------------------------------------------

    /// Number of a name, [`NONE`] when no file declares, gives or takes it.
    pub(crate) fn name_id(&self, text: &str) -> u32 {
        self.names.get(text).copied().unwrap_or(NONE)
    }

    /// Number of a name of a file.
    pub(crate) fn known(&self, file: u32, name: NameId) -> u32 {
        let names = &self.known[file as usize];
        names.get(name as usize).copied().unwrap_or(NONE)
    }

    pub(crate) fn text(&self, name: u32) -> &'s str {
        self.texts.get(name as usize).copied().unwrap_or("")
    }

    // ---- symbols ---------------------------------------------------------

    /// Number of a symbol of a file.
    pub(crate) fn number(&self, file: u32, symbol: u32) -> u32 {
        self.base[file as usize] + symbol
    }

    /// Place of a symbol in the list of its file.
    pub(crate) fn place_in_file(&self, symbol: u32) -> u32 {
        symbol - self.base[self.file(symbol) as usize]
    }

    pub(crate) fn file(&self, symbol: u32) -> u32 {
        self.file_of[symbol as usize]
    }

    pub(crate) fn kind(&self, symbol: u32) -> SymbolKind {
        self.symbols[symbol as usize].kind
    }

    pub(crate) fn name_of(&self, symbol: u32) -> u32 {
        self.name_of[symbol as usize]
    }

    pub(crate) fn owner(&self, symbol: u32) -> Option<u32> {
        let owner = self.owners[symbol as usize];
        (owner != NONE).then_some(owner)
    }

    /// Path of a symbol below its owner.
    pub(crate) fn part(&self, symbol: u32) -> &'s str {
        let part = self.symbols[symbol as usize].part;
        self.facts(self.file(symbol))
            .map_or("", |facts| facts.name(part))
    }

    /// Function at a path in an object that stands beside a symbol.
    pub(crate) fn in_object(&self, beside: u32, path: &str) -> Option<u32> {
        let key = (self.file(beside), self.owners[beside as usize], path);
        self.parts.get(&key).copied()
    }

    /// Says whether a path in an object leads on to a function.
    pub(crate) fn is_object(&self, beside: u32, path: &str) -> bool {
        let key = (self.file(beside), self.owners[beside as usize], path);
        self.objects.contains(&key)
    }

    /// Symbol and the symbols around it, from the inside to the outside.
    pub(crate) fn around(&self, symbol: Option<u32>) -> impl Iterator<Item = u32> {
        let mut steps = 0;
        std::iter::successors(symbol, move |at| {
            steps += 1;
            // No code nests this deep; a circle would.
            self.owner(*at).filter(|_| steps < 4096)
        })
    }
}
