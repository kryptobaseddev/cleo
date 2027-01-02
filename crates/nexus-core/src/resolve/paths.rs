//! From a written path to the file or folder it names.
//!
//! What the settings of a project say about paths is read again from their
//! files, which must still be as the scan found them.

use std::fs;
use std::path::Path;

use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::index::{Group, Index};
use super::{Gap, OpenReason, Seen};
use crate::evidence::without_comments;
use crate::scan::hex;

/// Endings that an import of JavaScript may leave out, in the order in which
/// the TypeScript compiler tries them. The last ones are for bundlers.
const ENDINGS: &[&str] = &[
    ".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json", ".svelte",
    ".vue",
];
/// Endings of built files, and of the sources they come from.
const BUILT: &[(&str, &[&str])] = &[
    (".js", &[".ts", ".tsx", ".d.ts"]),
    (".jsx", &[".tsx", ".d.ts"]),
    (".mjs", &[".mts", ".d.mts"]),
    (".cjs", &[".cts", ".d.cts"]),
];
/// Folders into which packages are built by custom, when no setting names one.
const OUTPUT: &[&str] = &["dist", "build", "lib", "out", "esm", "cjs", "types"];
/// Settings extend each other this deep at most.
const EXTENDS_LIMIT: u8 = 8;

/// Joins a path to a folder. `None` when it leaves the project.
pub(crate) fn join(folder: &str, path: &str) -> Option<String> {
    let mut steps: Vec<&str> = folder.split('/').filter(|step| !step.is_empty()).collect();
    for step in path.split('/') {
        match step {
            "" | "." => {}
            ".." => {
                steps.pop()?;
            }
            step => steps.push(step),
        }
    }
    Some(steps.join("/"))
}

/// Folder of a path, empty for the root.
pub(crate) fn folder(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

/// Path without its ending, which has two steps in `.d.ts`.
pub(crate) fn without_ending(path: &str) -> &str {
    let stem = path.rsplit_once('.').map_or(path, |(stem, _)| stem);
    stem.strip_suffix(".d").unwrap_or(stem)
}

/// A folder and those above it, up to the root.
fn above(path: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(path), |path| (!path.is_empty()).then(|| folder(path)))
}

/// What a compiler setting says about paths.
#[derive(Clone, Default)]
struct Compiler {
    base: Option<String>,
    /// Pattern, and the paths it stands for, relative to the project.
    paths: Vec<(String, Vec<String>)>,
    output: Option<String>,
    source: Option<String>,
}

struct Package {
    folder: String,
    manifest: Value,
}

/// Settings of the project and lists of its files, for every language.
#[derive(Default)]
pub(crate) struct Paths {
    compilers: FxHashMap<String, Compiler>,
    packages: Vec<Package>,
    package_names: FxHashMap<String, Vec<usize>>,
    package_folders: FxHashMap<String, usize>,
    /// Module path and folder of each `go.mod`, longest path first.
    go_modules: Vec<(String, String)>,
    /// Folder and name of each package of Go, with its files.
    pub(crate) go_packages: Vec<(String, String, Vec<u32>)>,
    /// Name in code and folder of each crate, and its first file.
    pub(crate) crates: FxHashMap<String, Vec<u32>>,
    /// Folder of a crate, and names it gives to others: new name, real name.
    pub(crate) renamed_crates: FxHashMap<(String, String), String>,
    /// Crates from outside that the project names, and those of the language.
    pub(crate) outside_crates: FxHashSet<String>,
    /// Folders that hold Python files, at any depth.
    python_folders: FxHashSet<String>,
    /// Packages of Python that no package holds, by name.
    python_packages: FxHashMap<String, Vec<u32>>,
    /// Files by their name, for languages that search a list of folders.
    by_name: FxHashMap<String, Vec<u32>>,
    pub(crate) gaps: Vec<Gap>,
}

impl Paths {
    pub(crate) fn read(root: &Path, index: &Index<'_>) -> Self {
        let mut paths = Self::default();
        let own = ["std", "core", "alloc", "proc_macro"].map(str::to_owned);
        paths.outside_crates.extend(own);
        for file in 0..index.files.len() as u32 {
            let path = index.path(file);
            let name = path.rsplit('/').next().unwrap_or(path);
            match name {
                "package.json" => paths.add_package(root, index, file),
                "go.mod" => paths.add_go_module(root, index, file),
                "Cargo.toml" => paths.add_crate(root, index, file),
                _ => {}
            }
            if matches!(index.group(file), Group::C | Group::Ruby) {
                let files = paths.by_name.entry(name.to_owned()).or_default();
                files.push(file);
            }
        }
        // Packages and links are known now, which settings can extend.
        for file in 0..index.files.len() as u32 {
            let path = index.path(file);
            let name = path.rsplit('/').next().unwrap_or(path);
            let is_first = !paths.compilers.contains_key(folder(path));
            if name == "tsconfig.json" || (name == "jsconfig.json" && is_first) {
                let mut found = paths.compiler(root, index, file, EXTENDS_LIMIT);
                if found.paths.is_empty() {
                    found.paths = paths.referenced_paths(root, index, file);
                }
                paths.compilers.insert(folder(path).to_owned(), found);
            }
        }
        paths.go_modules.sort_by(|one, other| {
            let longest = other.0.len().cmp(&one.0.len());
            longest.then_with(|| one.cmp(other))
        });
        paths.list_go(index);
        paths.list_python(index);
        paths.gaps.sort_by(|one, other| one.path.cmp(&other.path));
        paths.gaps.dedup();
        paths
    }

    /// Text of a file that has not changed since the scan.
    fn text(&mut self, root: &Path, index: &Index<'_>, file: u32) -> Option<String> {
        let (path, hash) = (index.path(file), &index.files[file as usize].content_hash);
        let bytes = fs::read(root.join(path)).ok();
        let bytes = bytes.filter(|bytes| Some(hex(&Sha256::digest(bytes))) == *hash);
        let text = bytes.and_then(|bytes| String::from_utf8(bytes).ok());
        if text.is_none() {
            self.gap(
                path,
                "The settings changed since the scan, or cannot be read",
            );
        }
        text
    }

    fn gap(&mut self, path: &str, reason: &str) {
        self.gaps.push(Gap {
            path: path.to_owned(),
            reason: reason.to_owned(),
        });
    }

    fn json(&mut self, root: &Path, index: &Index<'_>, file: u32) -> Option<Value> {
        let text = self.text(root, index, file)?;
        let value = serde_json::from_str(&without_comments(&text)).ok();
        if value.is_none() {
            self.gap(index.path(file), "The settings are no valid JSON");
        }
        value
    }

    // ---- JavaScript ------------------------------------------------------

    fn add_package(&mut self, root: &Path, index: &Index<'_>, file: u32) {
        let Some(manifest) = self.json(root, index, file) else {
            return;
        };
        let at = self.packages.len();
        let folder = folder(index.path(file)).to_owned();
        if let Some(name) = manifest.get("name").and_then(Value::as_str) {
            self.package_names
                .entry(name.to_owned())
                .or_default()
                .push(at);
        }
        self.package_folders.insert(folder.clone(), at);
        self.packages.push(Package { folder, manifest });
    }

    /// Reads a compiler setting with all it extends.
    fn compiler(&mut self, root: &Path, index: &Index<'_>, file: u32, limit: u8) -> Compiler {
        let mut compiler = Compiler::default();
        let Some(value) = self.json(root, index, file).filter(|_| limit > 0) else {
            return compiler;
        };
        let here = folder(index.path(file)).to_owned();
        let extended = match value.get("extends") {
            Some(Value::String(one)) => vec![one.as_str()],
            Some(Value::Array(many)) => many.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        for one in extended {
            let Some(above) = self.setting_at(index, &here, one) else {
                // SvelteKit writes this file when it builds. By its documentation
                // `$lib` is always the folder `src/lib`.
                if one.ends_with(".svelte-kit/tsconfig.json") {
                    let lib = join(&here, "src/lib").unwrap_or_default();
                    compiler.paths = vec![
                        ("$lib".to_owned(), vec![lib.clone()]),
                        ("$lib/*".to_owned(), vec![format!("{lib}/*")]),
                    ];
                    continue;
                }
                // One of an outside package says nothing about own paths.
                if one.starts_with('.') {
                    self.gap(
                        index.path(file),
                        "The settings extend a file that is not there",
                    );
                }
                continue;
            };
            let above = self.compiler(root, index, above, limit - 1);
            compiler.base = above.base.or(compiler.base);
            compiler.output = above.output.or(compiler.output);
            compiler.source = above.source.or(compiler.source);
            if !above.paths.is_empty() {
                compiler.paths = above.paths;
            }
        }
        let options = value.get("compilerOptions");
        let option = |name: &str| options.and_then(|options| options.get(name));
        let inside = |name: &str| option(name)?.as_str().and_then(|path| join(&here, path));
        compiler.base = inside("baseUrl").or(compiler.base);
        compiler.output = inside("outDir").or(compiler.output);
        compiler.source = inside("rootDir").or(compiler.source);
        if let Some(paths) = option("paths").and_then(Value::as_object) {
            let base = compiler.base.as_deref().unwrap_or(&here);
            let targets = |list: &Value| {
                let list = list.as_array().into_iter().flatten();
                list.filter_map(|one| join(base, one.as_str()?)).collect()
            };
            compiler.paths = paths
                .iter()
                .map(|(pattern, list)| (pattern.clone(), targets(list)))
                .collect();
        }
        compiler
    }

    fn setting_at(&self, index: &Index<'_>, here: &str, written: &str) -> Option<u32> {
        let path = if written.starts_with('.') {
            join(here, written)?
        } else {
            let (package, rest) = self.package_of(written)?;
            join(&self.packages[package].folder, rest)?
        };
        [
            path.clone(),
            format!("{path}.json"),
            format!("{path}/tsconfig.json"),
        ]
        .iter()
        .find_map(|path| index.file_at(path))
    }

    /// Paths of the settings that a `tsconfig.json` only refers to.
    fn referenced_paths(
        &mut self,
        root: &Path,
        index: &Index<'_>,
        file: u32,
    ) -> Vec<(String, Vec<String>)> {
        let value = self.json(root, index, file);
        let here = folder(index.path(file));
        let list = value.as_ref().and_then(|value| value.get("references"));
        let list = list.and_then(Value::as_array).into_iter().flatten();
        let named = list.filter_map(|one| one.get("path")?.as_str());
        let found: Vec<u32> = named
            // Those in other folders are found from the files there.
            .filter(|path| path.ends_with(".json"))
            .filter_map(|path| index.file_at(&join(here, path)?))
            .collect();
        let found = found.into_iter();
        found
            .flat_map(|file| self.compiler(root, index, file, EXTENDS_LIMIT).paths)
            .collect()
    }

    /// Folder of the package of JavaScript that a file belongs to.
    pub(crate) fn package_folder(&self, path: &str) -> &str {
        let mut folders = above(folder(path));
        let found = folders.find_map(|folder| self.package_folders.get(folder));
        found.map_or("", |at| self.packages[*at].folder.as_str())
    }

    /// Highest folder of Python around a file that is a package, or its own.
    pub(crate) fn python_top(&self, index: &Index<'_>, path: &str) -> String {
        let here = folder(path);
        let packages = above(here).take_while(|folder| self.is_python_package(index, folder));
        packages.last().unwrap_or(here).to_owned()
    }

    /// Package of this project that an import names, and the path behind it.
    fn package_of<'w>(&self, written: &'w str) -> Option<(usize, &'w str)> {
        let (name, rest) = package_name(written);
        let named = self.package_names.get(name)?;
        // A copy in a fixture stands inside of another package. The real one
        // stands in fewer.
        let depth = |at: &usize| {
            let folder = folder(&self.packages[*at].folder);
            above(folder)
                .filter(|folder| !folder.is_empty() && self.package_folders.contains_key(*folder))
                .count()
        };
        let least = named.iter().map(depth).min()?;
        let mut nearest = named.iter().filter(|at| depth(at) == least);
        let first = nearest.next()?;
        nearest.next().is_none().then_some((*first, rest))
    }

    /// Finds the module that an import of JavaScript names.
    pub(crate) fn javascript(&self, index: &Index<'_>, from: u32, written: &str) -> Seen {
        let missing = Seen::Open(OpenReason::ModuleNotFound);
        // `./icon.svg?raw` is the same file for a bundler.
        let written = written.split('?').next().unwrap_or(written);
        let here = folder(index.path(from));
        if matches!(written, "." | "..") || written.starts_with("./") || written.starts_with("../")
        {
            let found = join(here, written).and_then(|path| self.javascript_file(index, &path));
            return found.map_or(missing, Seen::File);
        }
        if written.starts_with("node:") {
            return Seen::Outside;
        }
        if written.starts_with('#') {
            let package = above(here).find_map(|folder| self.package_folders.get(folder));
            let package = package.map(|at| &self.packages[*at]);
            let found = package.and_then(|package| {
                let list = targets(package.manifest.get("imports")?, written);
                list.iter()
                    .find_map(|one| self.built_from(index, package, one))
            });
            return found.map_or(missing, Seen::File);
        }
        let compiler = above(here).find_map(|folder| self.compilers.get(folder));
        let mut is_named = false;
        if let Some(compiler) = compiler {
            let best = compiler
                .paths
                .iter()
                .filter_map(|(pattern, list)| Some((matched(pattern, written)?, pattern, list)))
                .max_by_key(|(_, pattern, _)| (!pattern.contains('*'), pattern.len()));
            if let Some((star, _, list)) = best {
                is_named = true;
                let mut paths = list.iter().map(|path| path.replace('*', star));
                if let Some(file) = paths.find_map(|path| self.javascript_file(index, &path)) {
                    return Seen::File(file);
                }
            }
            let below = compiler
                .base
                .as_deref()
                .and_then(|base| join(base, written));
            if let Some(file) = below.and_then(|path| self.javascript_file(index, &path)) {
                return Seen::File(file);
            }
        }
        let (name, _) = package_name(written);
        if let Some(same) = self.package_names.get(name) {
            let Some((at, rest)) = self.package_of(written) else {
                let folders = same.iter().map(|at| self.packages[*at].folder.as_str());
                let files = folders.filter_map(|folder| {
                    index.file_at(&join(folder, "package.json").unwrap_or_default())
                });
                return Seen::Files(files.collect());
            };
            let found = self.entry(index, &self.packages[at], rest);
            return found.map_or(missing, Seen::File);
        }
        if is_named || !is_package_name(name) {
            return missing;
        }
        Seen::Outside
    }

    /// File that stands at a path, with its ending left out or changed.
    fn javascript_file(&self, index: &Index<'_>, path: &str) -> Option<u32> {
        for (built, sources) in BUILT {
            if let Some(stem) = path.strip_suffix(built) {
                let found = sources
                    .iter()
                    .find_map(|ending| index.file_at(&format!("{stem}{ending}")));
                if found.is_some() {
                    return found;
                }
            }
        }
        if let Some(file) = index.file_at(path) {
            return Some(file);
        }
        if let Some(stem) = path.strip_suffix(".d.ts") {
            return self.javascript_file(index, &format!("{stem}.js"));
        }
        let with = |front: &str| {
            ENDINGS
                .iter()
                .find_map(|ending| index.file_at(&format!("{front}{ending}")))
        };
        let inside = if path.is_empty() {
            "index".to_owned()
        } else {
            format!("{path}/index")
        };
        let found = if path.is_empty() { None } else { with(path) };
        found
            .or_else(|| {
                let package = self.package_folders.get(path)?;
                let main = self.packages[*package].manifest.get("main")?.as_str()?;
                self.built_from(index, &self.packages[*package], main)
            })
            .or_else(|| with(&inside))
    }

    /// File that a package gives under a path, empty for the package itself.
    fn entry(&self, index: &Index<'_>, package: &Package, rest: &str) -> Option<u32> {
        let manifest = &package.manifest;
        let mut list = Vec::new();
        if let Some(exports) = manifest.get("exports") {
            let is_map = exports
                .as_object()
                .is_some_and(|map| map.keys().any(|key| key.starts_with('.')));
            if is_map {
                let wanted = if rest.is_empty() {
                    ".".to_owned()
                } else {
                    format!("./{rest}")
                };
                list = targets(exports, &wanted);
            } else if rest.is_empty() {
                leaves(exports, &mut list);
            }
        }
        if rest.is_empty() {
            let keys = ["source", "types", "typings", "module", "main"];
            let named = keys.iter().filter_map(|key| manifest.get(key)?.as_str());
            list.extend(named.map(str::to_owned));
            list.extend(["index".to_owned(), "src/index".to_owned()]);
        } else {
            list.extend([rest.to_owned(), format!("src/{rest}")]);
        }
        list.iter()
            .find_map(|one| self.built_from(index, package, one))
    }

    /// Source of a file that a package names, which may be a built one.
    fn built_from(&self, index: &Index<'_>, package: &Package, path: &str) -> Option<u32> {
        let whole = join(&package.folder, path)?;
        if let Some(file) = self.javascript_file(index, &whole) {
            return Some(file);
        }
        if let Some(compiler) = self.compilers.get(&package.folder)
            && let Some(output) = &compiler.output
            && let Some(rest) = whole.strip_prefix(output.as_str())
        {
            let source = compiler.source.as_deref().unwrap_or(&package.folder);
            let path = join(source, rest)?;
            if let Some(file) = self.javascript_file(index, &path) {
                return Some(file);
            }
        }
        let mut rest = path.trim_start_matches("./");
        while let Some((first, behind)) = rest.split_once('/') {
            if !OUTPUT.contains(&first) {
                break;
            }
            rest = behind;
            let found = [format!("src/{rest}"), rest.to_owned()]
                .iter()
                .find_map(|one| self.javascript_file(index, &join(&package.folder, one)?));
            if found.is_some() {
                return found;
            }
        }
        None
    }

    // ---- Python ----------------------------------------------------------

    fn list_python(&mut self, index: &Index<'_>) {
        for file in index.files_of(Group::Python) {
            let path = index.path(file);
            for one in above(folder(path)) {
                if !self.python_folders.insert(one.to_owned()) {
                    break;
                }
            }
            let here = folder(path);
            let is_package = path.ends_with("__init__.py") && !here.is_empty();
            if is_package && !self.is_python_package(index, folder(here)) {
                let name = here.rsplit('/').next().unwrap_or(here).to_owned();
                self.python_packages.entry(name).or_default().push(file);
            }
        }
    }

    fn is_python_package(&self, index: &Index<'_>, folder: &str) -> bool {
        join(folder, "__init__.py").is_some_and(|path| index.file_at(&path).is_some())
    }

    /// Module or package at a path.
    pub(crate) fn python_at(&self, index: &Index<'_>, path: &str) -> Option<Seen> {
        let ends = [".py", "/__init__.py", ".pyi", "/__init__.pyi"];
        let file = ends.iter().find_map(|end| {
            let path = format!("{path}{end}");
            index.file_at(path.trim_start_matches('/'))
        });
        let as_folder = || {
            let is_one = self.python_folders.contains(path);
            is_one.then(|| Seen::Folder(path.to_owned()))
        };
        file.map(Seen::File).or_else(as_folder)
    }

    /// Finds the module that an import of Python names.
    pub(crate) fn python(&self, index: &Index<'_>, from: u32, written: &str) -> Seen {
        let missing = Seen::Open(OpenReason::ModuleNotFound);
        let here = folder(index.path(from));
        let name = written.trim_start_matches('.');
        let dots = written.len() - name.len();
        let path = name.replace('.', "/");
        if dots > 0 {
            let base = above(here).nth(dots - 1);
            let found = base
                .and_then(|base| join(base, &path))
                .and_then(|path| self.python_at(index, &path));
            return found.unwrap_or(missing);
        }
        let first = name.split('.').next().unwrap_or(name);
        // Inside of a package only its top folder is searched.
        for root in above(here).filter(|root| !self.is_python_package(index, root)) {
            for root in [Some(root.to_owned()), join(root, "src")] {
                let Some(root) = root else { continue };
                let at = |path: &str| self.python_at(index, &join(&root, path)?);
                if at(first).is_some() {
                    return at(&path).unwrap_or(missing);
                }
            }
        }
        match self.python_packages.get(first).map(Vec::as_slice) {
            // A file of a package can be run as a script, and then the files
            // beside it come first. Nothing here says how it is run.
            None => match join(here, first).and_then(|path| self.python_at(index, &path)) {
                Some(Seen::File(beside)) => Seen::Files(vec![beside]),
                _ => Seen::Outside,
            },
            Some([one]) => {
                let root = folder(folder(index.path(*one)));
                let found = join(root, &path).and_then(|path| self.python_at(index, &path));
                found.unwrap_or(missing)
            }
            Some(many) => Seen::Files(many.to_vec()),
        }
    }

    // ---- Go --------------------------------------------------------------

    fn add_go_module(&mut self, root: &Path, index: &Index<'_>, file: u32) {
        let Some(text) = self.text(root, index, file) else {
            return;
        };
        let name = text.lines().find_map(|line| {
            let rest = line.trim().strip_prefix("module")?;
            let name = rest.split("//").next()?.trim();
            (rest.starts_with([' ', '\t']) && !name.is_empty()).then(|| name.trim_matches('"'))
        });
        if let Some(name) = name {
            let folder = folder(index.path(file)).to_owned();
            self.go_modules.push((name.to_owned(), folder));
        }
    }

    fn list_go(&mut self, index: &Index<'_>) {
        let mut files: Vec<(&str, &str, u32)> = index
            .files_of(Group::Go)
            .filter_map(|file| {
                let facts = index.facts(file)?;
                let name = facts.package.map_or("", |name| facts.name(name));
                Some((folder(index.path(file)), name, file))
            })
            .collect();
        files.sort_unstable();
        for (folder, name, file) in files {
            match self.go_packages.last_mut() {
                Some(last) if last.0 == folder && last.1 == name => last.2.push(file),
                _ => {
                    let package = (folder.to_owned(), name.to_owned(), vec![file]);
                    self.go_packages.push(package);
                }
            }
        }
    }

    /// Finds the package that an import of Go names.
    pub(crate) fn go(&self, written: &str) -> Seen {
        let found = self.go_modules.iter().find_map(|(module, folder)| {
            let rest = written.strip_prefix(module.as_str())?;
            (rest.is_empty() || rest.starts_with('/')).then(|| join(folder, rest))
        });
        let Some(folder) = found else {
            return Seen::Outside;
        };
        let folder = folder.unwrap_or_default();
        let from = self.go_packages.partition_point(|one| one.0 < folder);
        let mut here =
            (from..self.go_packages.len()).take_while(|at| self.go_packages[*at].0 == folder);
        // Tests may stand in a package of their own beside the real one.
        let package = here.find(|at| !self.go_packages[*at].1.ends_with("_test"));
        package.map_or(Seen::Open(OpenReason::ModuleNotFound), |at| {
            Seen::GoPackage(at as u32)
        })
    }

    // ---- Rust ------------------------------------------------------------

    /// Reads the names in a `Cargo.toml`.
    ///
    /// shortcut: one line for one value, as `cargo` writes them. Tables that go
    /// over several lines are not read; a real parser is needed if that is met.
    fn add_crate(&mut self, root: &Path, index: &Index<'_>, file: u32) {
        let Some(text) = self.text(root, index, file) else {
            return;
        };
        let here = folder(index.path(file)).to_owned();
        let (mut section, mut name, mut lib, mut path) = ("", None, None, "src/lib.rs");
        let in_code = |name: &str| name.replace('-', "_");
        for line in text.lines().map(str::trim) {
            if line.starts_with('[') {
                section = line.split('#').next().unwrap_or(line).trim();
                let table = section.rsplit_once("dependencies.");
                if let Some((_, name)) = table {
                    let name = name.trim_end_matches(']').trim_matches('"');
                    self.outside_crates.insert(in_code(name));
                }
                continue;
            }
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            let key = key.trim().trim_matches('"');
            let quoted = value.split('"').nth(1);
            match (section, key) {
                ("[package]", "name") => name = quoted.map(in_code),
                ("[lib]", "name") => lib = quoted.map(in_code),
                ("[lib]", "path") => path = quoted.unwrap_or(path),
                _ if section.contains("dependencies") => {
                    let name = key.split('.').next().unwrap_or(key);
                    self.outside_crates.insert(in_code(name));
                    let real = value.split_once("package").and_then(|(_, rest)| {
                        rest.trim_start().strip_prefix('=')?.split('"').nth(1)
                    });
                    if let Some(real) = real {
                        let key = (here.clone(), in_code(key));
                        self.renamed_crates.insert(key, in_code(real));
                    }
                }
                _ => {}
            }
        }
        let first = join(&here, path).and_then(|path| index.file_at(&path));
        if let (Some(name), Some(first)) = (lib.or(name), first) {
            self.crates.entry(name).or_default().push(first);
        }
    }

    /// Crates of this name, as the code of a file calls them.
    pub(crate) fn crates_named(&self, from: &str, name: &str) -> &[u32] {
        let real = above(folder(from))
            .find_map(|folder| {
                let key = (folder.to_owned(), name.to_owned());
                self.renamed_crates.get(&key)
            })
            .map_or(name, String::as_str);
        self.crates.get(real).map_or(&[], Vec::as_slice)
    }

    // ---- C and Ruby ------------------------------------------------------

    /// Files of a group whose path ends with the written one.
    fn with_end(&self, index: &Index<'_>, group: Group, written: &str) -> Vec<u32> {
        let name = written.rsplit('/').next().unwrap_or(written);
        let files = self.by_name.get(name).into_iter().flatten().copied();
        files
            .filter(|file| {
                let rest = index.path(*file).strip_suffix(written);
                index.group(*file) == group
                    && rest.is_some_and(|rest| rest.is_empty() || rest.ends_with('/'))
            })
            .collect()
    }

    /// Finds the file that an `#include` names.
    pub(crate) fn include(&self, index: &Index<'_>, from: u32, written: &str) -> Seen {
        if written.starts_with('<') {
            return Seen::Outside;
        }
        let near = join(folder(index.path(from)), written);
        if let Some(file) = near.and_then(|path| index.file_at(&path)) {
            return Seen::File(file);
        }
        // The list of folders stands in the build files.
        let written = written.trim_start_matches("../").trim_start_matches("./");
        one_of(self.with_end(index, Group::C, written))
    }

    /// Finds the file that a `require` of Ruby names.
    pub(crate) fn ruby(&self, index: &Index<'_>, from: u32, written: &str) -> Seen {
        let written = written.strip_suffix(".rb").unwrap_or(written);
        let file = format!("{written}.rb");
        if written.starts_with('.') {
            let found = join(folder(index.path(from)), &file);
            let found = found.and_then(|path| index.file_at(&path));
            return found.map_or(Seen::Open(OpenReason::ModuleNotFound), Seen::File);
        }
        let all = self.with_end(index, Group::Ruby, &file);
        let in_lib: Vec<u32> = all
            .iter()
            .copied()
            .filter(|one| {
                let rest = index.path(*one).strip_suffix(file.as_str());
                rest.is_some_and(|rest| rest == "lib/" || rest.ends_with("/lib/"))
            })
            .collect();
        one_of(if in_lib.is_empty() { all } else { in_lib })
    }
}

fn one_of(files: Vec<u32>) -> Seen {
    match files.as_slice() {
        [] => Seen::Outside,
        [one] => Seen::File(*one),
        _ => Seen::Files(files),
    }
}

/// Splits `@a/b/c` and `b/c` into the package and the path in it.
fn package_name(written: &str) -> (&str, &str) {
    let scope = if written.starts_with('@') {
        written.find('/').map_or(0, |at| at + 1)
    } else {
        0
    };
    match written[scope..].find('/') {
        Some(at) => (&written[..scope + at], &written[scope + at + 1..]),
        None => (written, ""),
    }
}

/// `@/x` and `~/x` are names of a bundler, and no package can be called so.
fn is_package_name(name: &str) -> bool {
    let plain = |one: &str| {
        one.starts_with(|first: char| first.is_ascii_alphanumeric() || first == '_')
            && !one.contains([' ', ':', '\\', '$', '{'])
    };
    match name.strip_prefix('@') {
        Some(rest) => rest
            .split_once('/')
            .is_some_and(|(one, two)| plain(one) && plain(two)),
        None => plain(name),
    }
}

/// What stands for the star when a pattern fits. Empty for one without a star.
fn matched<'w>(pattern: &str, written: &'w str) -> Option<&'w str> {
    match pattern.split_once('*') {
        None => (pattern == written).then_some(""),
        Some((front, behind)) => written.strip_prefix(front)?.strip_suffix(behind),
    }
}

/// Paths that a map of exports or imports gives for a name.
fn targets(map: &Value, wanted: &str) -> Vec<String> {
    let entries = map.as_object().into_iter().flatten();
    let best = entries
        .filter_map(|(pattern, value)| Some((matched(pattern, wanted)?, pattern, value)))
        .max_by_key(|(_, pattern, _)| (!pattern.contains('*'), pattern.len()));
    let mut list = Vec::new();
    if let Some((star, _, value)) = best {
        leaves(value, &mut list);
        for one in &mut list {
            *one = one.replace('*', star);
        }
    }
    list
}

/// Every path in a value that depends on conditions.
fn leaves(value: &Value, list: &mut Vec<String>) {
    let mut open = vec![value];
    while let Some(value) = open.pop() {
        match value {
            Value::String(path) => list.push(path.clone()),
            Value::Array(many) => open.extend(many.iter().rev()),
            Value::Object(many) => open.extend(many.values().rev()),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_joined_inside_of_the_project() {
        assert_eq!(join("a/b", "../c/./d"), Some("a/c/d".to_owned()));
        assert_eq!(join("", "../c"), None);
        assert_eq!(above("a/b").collect::<Vec<_>>(), ["a/b", "a", ""]);
    }

    #[test]
    fn names_of_packages_are_told_from_paths() {
        assert_eq!(package_name("@a/b/c/d"), ("@a/b", "c/d"));
        assert_eq!(package_name("b/c"), ("b", "c"));
        assert!(is_package_name("@a/b") && is_package_name("lodash"));
        assert!(!is_package_name("@/a") && !is_package_name("~") && !is_package_name("@"));
        assert_eq!(matched("@/*", "@/a/b"), Some("a/b"));
        assert_eq!(matched("a", "b"), None);
    }
}
