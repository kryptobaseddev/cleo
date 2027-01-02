//! From references to edges: a small project for each language, with the edges
//! written by hand, and names that look right and are not.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

/// Checks that no line holds all of these parts.
fn assert_none(lines: &[String], parts: &[&str]) {
    let found: Vec<&String> = lines
        .iter()
        .filter(|line| parts.iter().all(|part| line.contains(part)))
        .collect();
    assert!(found.is_empty(), "{parts:?} in {found:#?}");
}

const LIB: &[(&str, &str)] = &[
    ("package.json", r#"{"name":"root","private":true}"#),
    (
        "tsconfig.json",
        "{\n  // Own names.\n  \"extends\": \"./base.json\",\n  \"compilerOptions\": {},\n}",
    ),
    (
        "base.json",
        r#"{"compilerOptions":{"paths":{"@lib/*":["packages/lib/src/*"]}}}"#,
    ),
    (
        "packages/lib/package.json",
        r#"{"name":"@own/lib","exports":{".":{"types":"./dist/index.d.ts"},"./deep/*":"./dist/deep/*.js"}}"#,
    ),
    (
        "packages/lib/src/index.ts",
        "export * from './a.js';\nexport * from './b';\nexport { run as start } from './b';\n\
         export { default as Shop } from './shop';\nexport * as store from './store';\n",
    ),
    (
        "packages/lib/src/a.ts",
        "export function one() {}\nexport const both = 1;\n",
    ),
    (
        "packages/lib/src/b.ts",
        "export function run() {}\nexport const both = 2;\n",
    ),
    (
        "packages/lib/src/shop.ts",
        "import type { Store } from './store';
export default class Shop {
  constructor(private readonly store: Store) {}
  sell() { this.store.save(); return this.size; }
  get size(): number { return 1; }
  set size(value: number) {}
}
",
    ),
    (
        "packages/lib/src/store.ts",
        "export interface Store { save(): void; path: string }
export class Disk implements Store { path = ''; save() {} }
export function open(): Promise<Disk> { return Promise.resolve(new Disk()); }
",
    ),
    (
        "packages/lib/src/deep/x.ts",
        "export const deep = () => 1;\n",
    ),
];

fn with_lib(more: &[(&'static str, &'static str)]) -> Resolved {
    let mut files = LIB.to_vec();
    files.extend(more);
    resolved(&files)
}

#[test]
fn typescript_follows_imports_to_the_source() {
    let all = with_lib(&[(
        "app/main.ts",
        "import { one, start, Shop, both, store } from '@own/lib';
import { deep } from '@own/lib/deep/x';
import { run as again } from '@lib/b';
import * as all from '@own/lib';
import { readFile } from 'node:fs';
export async function main(shop: Shop) {
  one(); start(); deep(); again(); all.one();
  shop.sell();
  new Shop(other);
  shop.size = 1;
  const disk = await store.open();
  disk.save();
  readFile('x');
}
export const other = both;
",
    )]);
    let edges = all.edges();
    assert_has(
        &edges,
        &[
            "app/main.ts imports packages/lib/src/index.ts 100",
            "app/main.ts imports packages/lib/src/deep/x.ts 100",
            "app/main.ts imports packages/lib/src/b.ts 100",
            "app/main.ts imports module:node:fs 100",
            "packages/lib/src/index.ts imports packages/lib/src/a.ts 100",
            "packages/lib/src/index.ts imports packages/lib/src/shop.ts::Shop 90",
            "packages/lib/src/index.ts imports packages/lib/src/b.ts::run 90",
            "app/main.ts::main calls packages/lib/src/a.ts::one 90",
            "app/main.ts::main calls packages/lib/src/b.ts::run 90",
            "app/main.ts::main calls packages/lib/src/deep/x.ts::deep 90",
            "app/main.ts::main calls packages/lib/src/shop.ts::Shop.sell 80",
            "app/main.ts::main calls packages/lib/src/shop.ts::Shop 90",
            "app/main.ts::main calls packages/lib/src/shop.ts::Shop.constructor 80",
            "app/main.ts::main accesses packages/lib/src/shop.ts::Shop 90",
            "app/main.ts::main accesses packages/lib/src/shop.ts::Shop.size~2 80",
            "app/main.ts::main calls packages/lib/src/store.ts::open 90",
            "app/main.ts::main calls packages/lib/src/store.ts::Disk.save 80",
            "packages/lib/src/shop.ts::Shop.sell calls packages/lib/src/store.ts::Store.save 80",
            "packages/lib/src/shop.ts::Shop.sell accesses packages/lib/src/shop.ts::Shop.size 80",
            "packages/lib/src/store.ts::Disk implements packages/lib/src/store.ts::Store 95",
            "packages/lib/src/store.ts::Disk.save method_implements packages/lib/src/store.ts::Store.save 80",
            "packages/lib/src/store.ts::Disk.path method_implements packages/lib/src/store.ts::Store.path 80",
        ],
    );
    assert_none(&edges, &["main accesses", "Shop.size 80"]);
    assert_none(&edges, &["both"]);
    assert_eq!(
        all.open(),
        [
            "app/main.ts accesses both: many_symbols [packages/lib/src/a.ts::both, packages/lib/src/b.ts::both]"
        ]
    );
}

#[test]
fn a_name_that_only_looks_the_same_is_no_use() {
    let all = resolved(&[
        (
            "real.ts",
            "export function target() {}\nexport class Box { open() {} }\n",
        ),
        (
            "other.ts",
            "export function target() {}\nexport class Crate { open() {} }\n",
        ),
        (
            "a.ts",
            "import { target } from './real';
// target() in a comment
const text = 'target()';
function mocked() { const target = () => 1; return target(); }
function given(target: () => void) { target(); }
function caught() { try {} catch (target) { target(); } }
function generic<Box>(box: Box) { box.open(); }
",
        ),
        ("b.ts", "target();\nfunction unknown(x) { x.open(); }\n"),
        (
            "c.ts",
            "import { Crate } from './other';\nexport function use(c: Crate) { c.open(); }\n",
        ),
    ]);
    // An import that is left over still names the function.
    assert_eq!(all.users("real.ts::target"), ["a.ts imports"]);
    assert!(all.users("other.ts::target").is_empty());
    assert!(all.users("real.ts::Box.open").is_empty());
    assert_eq!(all.users("other.ts::Crate.open"), ["c.ts::use calls"]);
    assert_has(
        &all.open(),
        &[
            "b.ts calls target: no_binding [other.ts::target, real.ts::target]",
            "b.ts::unknown calls open: unknown_receiver [other.ts::Crate.open, real.ts::Box.open]",
            "a.ts::generic calls open: unknown_receiver [other.ts::Crate.open, real.ts::Box.open]",
        ],
    );
}

#[test]
fn javascript_modules_of_node_give_what_they_assign() {
    let all = resolved(&[
        (
            "lib/shop.js",
            "const { check } = require('./check');
class Shop { sell() { return check(); } }
Shop.prototype.close = function () {};
module.exports = Shop;
",
        ),
        ("lib/check.js", "exports.check = function () {};\n"),
        (
            "lib/all.js",
            "const Shop = require('./shop');\nmodule.exports = { Shop, make };\nfunction make() { return new Shop(); }\n",
        ),
        (
            "index.js",
            "const Shop = require('./lib/shop');
const { make } = require('./lib/all');
const all = require('./lib/all');
function run() { const shop = new Shop(); shop.sell(); shop.close(); make(); all.make(); }
const api = { inner: { go() {} } };
api.inner.go();
",
        ),
    ]);
    assert_has(
        &all.edges(),
        &[
            "lib/shop.js::Shop.sell calls lib/check.js::check 90",
            "index.js::run calls lib/shop.js::Shop 90",
            "index.js::run calls lib/shop.js::Shop.sell 80",
            "index.js::run calls lib/shop.js::Shop.close 80",
            "index.js::run calls lib/all.js::make 90",
            "lib/all.js::make calls lib/shop.js::Shop 90",
            "index.js calls index.js::api.inner.go 95",
        ],
    );
    assert!(all.open().is_empty(), "{:#?}", all.open());
}

#[test]
fn modules_that_are_brought_in_on_the_spot_are_followed() {
    let all = resolved(&[
        (
            "a.ts",
            "export function run() {}\nexport class Box { open() {} }\n",
        ),
        (
            "b.cjs",
            "const make = require('./c.cjs').make;\nrequire('./c.cjs').make();\n",
        ),
        ("c.cjs", "exports.make = function () {};\n"),
        (
            "main.ts",
            "async function main() {
  (await import('./a')).run();
  new (await import('./a')).Box();
}
",
        ),
        (
            "web/tsconfig.json",
            r#"{"extends":"./.svelte-kit/tsconfig.json"}"#,
        ),
        ("web/src/lib/x.ts", "export const x = 1;\n"),
        (
            "web/src/a.ts",
            "import { x } from '$lib/x';\nexport const y = x;\n",
        ),
    ]);
    assert_has(
        &all.edges(),
        &[
            "main.ts::main calls a.ts::run 90",
            "main.ts::main calls a.ts::Box 90",
            "b.cjs calls c.cjs::make 90",
            "b.cjs accesses c.cjs::make 90",
            "web/src/a.ts accesses web/src/lib/x.ts::x 90",
        ],
    );
    assert!(all.open().is_empty() && all.graph.gaps.is_empty());
}

#[test]
fn objects_and_declared_modules_hide_no_use() {
    let all = resolved(&[
        (
            "deps.ts",
            "export interface Deps { run(): void }
export const deps: Deps = { run() {} };
export function make() { return { stop: () => 1 }; }
const held = { Box: class {} };
export function start(x: Deps) { x.run(); }
",
        ),
        (
            "types/far.d.ts",
            "declare module 'far' { export function go(): void; }\n",
        ),
        (
            "types/more.d.ts",
            "declare module 'far' { export const more: number; }\n",
        ),
        ("a.ts", "import { go, other } from 'far';\ngo(); other();\n"),
        ("twin.js", "export function both() {}\n"),
        ("twin.d.ts", "export function both(): void;\n"),
        ("b.ts", "import { both } from './twin.js';\nboth();\n"),
    ]);
    assert_has(
        &all.edges(),
        &[
            "deps.ts::deps.run method_implements deps.ts::Deps.run 80",
            "a.ts imports types/far.d.ts 100",
            "a.ts calls types/far.d.ts::far.go 90",
            "b.ts calls twin.d.ts::both 90",
        ],
    );
    let doubts = |id: &str| all.graph.doubts(&all.scan, all.node(id));
    for id in ["deps.ts::make.stop", "deps.ts::held.Box"] {
        assert!(!doubts(id).unread.is_empty(), "{id}");
    }
    assert_eq!(
        doubts("deps.ts::deps.run").through,
        [all.node("deps.ts::Deps.run")]
    );
    assert_eq!(
        doubts("twin.js::both").through,
        [all.node("twin.d.ts::both")]
    );
    assert!(all.open().is_empty(), "{:#?}", all.open());
}

/// Names of the doubts about a symbol that come from dynamic uses.
fn dynamic(all: &Resolved, id: &str) -> Vec<String> {
    let doubts = all.graph.doubts(&all.scan, all.node(id));
    let uses = doubts
        .dynamic
        .iter()
        .map(|at| &all.graph.dynamic[*at as usize]);
    uses.map(|one| {
        format!(
            "{}: {}",
            all.scan.files[one.file as usize].path,
            word(&one.reason)
        )
    })
    .collect()
}

#[test]
fn what_only_the_running_program_knows_is_a_doubt_for_what_it_can_reach() {
    let all = resolved(&[
        ("package.json", r#"{"name":"root"}"#),
        ("lib/a.ts", "export function one() {}\nfunction own() {}\n"),
        ("lib/index.ts", "export * from './a';\n"),
        ("lib/b.ts", "export function two() {}\n"),
        (
            "lib/shop.ts",
            "export class Shop { sell() {} }\nexport class Other { sell() {} }\n",
        ),
        ("plug/c.ts", "export function three() {}\n"),
        ("far/package.json", r#"{"name":"far"}"#),
        ("far/d.ts", "export function four() {}\n"),
        (
            "whole.ts",
            "import * as lib from './lib';\nexport const all = Object.values(lib);\n",
        ),
        (
            "member.ts",
            "import { Shop } from './lib/shop';
export function pick(shop: Shop, name: 'sell') { return shop[name]; }
export const list = [1, 2];
for (let i = 0; i < 2; i++) { list[0]; }
",
        ),
        (
            "path.ts",
            "export async function load(name: string) { return import(`./plug/${name}.js`); }\n",
        ),
    ]);
    assert_eq!(dynamic(&all, "lib/a.ts::one"), ["whole.ts: whole_module"]);
    assert!(dynamic(&all, "lib/a.ts::own").is_empty());
    assert!(dynamic(&all, "lib/b.ts::two").is_empty());
    assert_eq!(
        dynamic(&all, "lib/shop.ts::Shop.sell"),
        ["member.ts: computed_member"]
    );
    assert!(dynamic(&all, "lib/shop.ts::Other.sell").is_empty());
    assert!(dynamic(&all, "lib/shop.ts::Other").is_empty());
    assert_eq!(
        dynamic(&all, "plug/c.ts::three"),
        ["path.ts: unknown_module"]
    );
    assert!(dynamic(&all, "far/d.ts::four").is_empty());
}

#[test]
fn a_module_by_a_computed_path_is_followed_by_its_names() {
    let taken = |code: &str| {
        let source = format!("export async function load(path: string) {{ {code} }}\n");
        let all = resolved(&[
            (
                "a.ts",
                "export function run() {}\nexport function other() {}\n",
            ),
            ("load.ts", source.as_str()),
        ]);
        let run = all.graph.doubts(&all.scan, all.node("a.ts::run"));
        let other = all.graph.doubts(&all.scan, all.node("a.ts::other"));
        assert!(!run.is_clear(), "{code}");
        other.is_clear()
    };
    // The names that are taken can be seen: only those are in doubt.
    assert!(taken("const { run } = await import(path); run();"));
    assert!(taken("(await import(path)).run();"));
    assert!(taken("const all = await import(path); all.run();"));
    // The module is given on.
    assert!(!taken("return import(path);"));
    assert!(!taken("const all = await import(path); use(all);"));
    assert!(!taken("const { ...all } = await import(path); use(all);"));
}

#[test]
fn reflection_is_a_doubt_near_the_call() {
    let all = resolved(&[
        ("m/__init__.py", ""),
        (
            "m/a.py",
            "class Shop:\n    def sell(self): pass\n\ndef free(): pass\n",
        ),
        (
            "m/b.py",
            "from m.a import Shop\n\ndef pick(name):\n    return getattr(Shop(), name)\n",
        ),
        ("m/c.py", "def far(): pass\n"),
        ("own.py", "def near(): pass\n"),
        (
            "a/A.java",
            "package a;\nclass A { void one() {} }\nclass B { Object two(String n) throws Exception { return Class.forName(n); } }\n",
        ),
        ("b/C.java", "package b;\nclass C { void three() {} }\n"),
    ]);
    assert_eq!(dynamic(&all, "m/a.py::Shop.sell"), ["m/b.py: reflection"]);
    assert_eq!(dynamic(&all, "m/a.py::free"), ["m/b.py: reflection"]);
    assert!(dynamic(&all, "m/c.py::far").is_empty());
    assert!(dynamic(&all, "own.py::near").is_empty());
    assert_eq!(dynamic(&all, "a/A.java::A.one"), ["a/A.java: reflection"]);
    assert!(dynamic(&all, "b/C.java::C.three").is_empty());
}

#[test]
fn names_in_a_format_are_uses() {
    let all = resolved(&[(
        "a.rs",
        "const TABLE: &str = \"a\";\nconst WIDE: usize = 3;\nconst NOT: u8 = 1;\nconst NOR: u8 = 1;\nfn a(own: u8) { let b = format!(\"SELECT {TABLE:?} {own} {{NOT}} {0:>WIDE$}\", 1); c(\"{NOR}\"); }\n",
    )]);
    assert_eq!(all.users("a.rs::TABLE"), ["a.rs::a accesses"]);
    assert_eq!(all.users("a.rs::WIDE"), ["a.rs::a accesses"]);
    assert!(all.users("a.rs::NOT").is_empty());
    // This text is no format, but the name stands alone in it.
    assert!(all.users("a.rs::NOR").is_empty());
    let doubts = all.graph.doubts(&all.scan, all.node("a.rs::NOR"));
    assert_eq!(doubts.texts.len(), 1);
}

#[test]
fn a_script_in_a_package_may_mean_the_file_beside_it() {
    let all = resolved(&[
        ("m/__init__.py", ""),
        ("m/finder.py", "def find_first(): pass\ndef alone(): pass\n"),
        ("m/run.py", "from finder import find_first\nfind_first()\n"),
    ]);
    let doubts = |id: &str| all.graph.doubts(&all.scan, all.node(id));
    assert!(!doubts("m/finder.py::find_first").open.is_empty());
    assert!(doubts("m/finder.py::alone").is_clear());
}

#[test]
fn a_block_without_a_name_is_not_called_unused() {
    let all = resolved(&[(
        "a.rs",
        "struct A;\nimpl A { fn run(&self) {} }\nfn alone() {}\n",
    )]);
    let doubts = |id: &str| all.graph.doubts(&all.scan, all.node(id));
    assert!(!doubts("a.rs::impl A").is_clear());
    assert!(doubts("a.rs::A.run").is_clear() && doubts("a.rs::alone").is_clear());
}

#[test]
fn who_is_given_a_symbol_may_call_it() {
    let all = resolved(&[
        (
            "a.rs",
            "#[napi]\nfn out() {}\n#[no_mangle]\nextern \"C\" fn old() {}\n#[test]\nfn plain() {}\n#[serde(default = \"own\")]\nstruct A;\nfn own() {}\n",
        ),
        (
            "a.py",
            "@app.route('/')\ndef page(): pass\n\nclass Shop:\n    @staticmethod\n    def sell(): pass\n    def other(self): pass\n\npatch('a.Shop.sell')\n",
        ),
        (
            "A.java",
            "@Controller class A { void list() {} }\nclass B { @Override public void run() {} @Bean void make() {} }\n",
        ),
        ("a.rb", "def sell; end\ndef stay; end\ncall(:sell)\n"),
    ]);
    let doubts = |id: &str| all.graph.doubts(&all.scan, all.node(id));
    for id in [
        "a.rs::out",
        "a.rs::old",
        "a.py::page",
        "A.java::A.list",
        "A.java::B.make",
    ] {
        assert!(doubts(id).is_decorated, "{id}");
    }
    for id in ["a.rs::plain", "a.py::Shop.sell", "A.java::B.run"] {
        assert!(!doubts(id).is_decorated, "{id}");
    }
    for id in ["a.rs::own", "a.py::Shop.sell", "a.rb::sell"] {
        assert_eq!(doubts(id).texts.len(), 1, "{id}");
    }
    for id in ["a.rs::plain", "a.py::Shop.other", "a.rb::stay"] {
        assert!(doubts(id).is_clear(), "{id}: {:?}", doubts(id));
    }
}

#[test]
fn a_text_mentions_a_name_and_a_setting_may_use_it() {
    let check = |path: &'static str, text: &'static str| {
        let all = resolved(&[("a.ts", "export class Shop { save() {} }\n"), (path, text)]);
        all.graph.doubts(&all.scan, all.node("a.ts::Shop.save"))
    };
    let doubts = check("README.md", "Call `save` first.\n");
    assert!(doubts.is_clear());
    assert_eq!(doubts.mentions, [0]);
    for (path, text) in [
        ("page.html", "<a onclick=\"b.save()\">"),
        ("run.yaml", "handler: a.save\n"),
        ("Makefile", "all: save\n"),
    ] {
        let doubts = check(path, text);
        assert_eq!(
            (doubts.files.len(), doubts.unknown_files.len()),
            (1, 0),
            "{path}"
        );
        assert!(check(path, "nothing: here\n").is_clear(), "{path}");
    }
    let doubts = check("data.strange", "a\0b\0");
    assert!(!doubts.is_clear() && doubts.is_clear_but_for_unknown_files());
}

#[test]
fn headers_are_read_as_cpp_when_the_project_has_no_c() {
    let header = "class Shop { public: void sell(); };\n";
    let source = "#include \"shop.h\"\nvoid Shop::sell() {}\nvoid run() { Shop a; a.sell(); }\n";
    let all = resolved(&[("shop.h", header), ("shop.cpp", source)]);
    assert_has(
        &all.edges(),
        &["shop.cpp::run calls shop.cpp::Shop.sell 80"],
    );
    assert_eq!(all.scan.files[1].language.as_deref(), Some("cpp"));
    let all = resolved(&[
        ("shop.h", header),
        ("shop.cpp", source),
        ("a.c", "int a;\n"),
    ]);
    let header = all.scan.files.iter().find(|file| file.path == "shop.h");
    assert_eq!(header.unwrap().language.as_deref(), Some("c"));
}

#[test]
fn a_variable_is_no_module_in_rust() {
    let all = resolved(&[
        (
            "src/lib.rs",
            "mod dog;\n#[path = \"own_tests.rs\"]\nmod tests;\n",
        ),
        (
            "src/dog.rs",
            "pub struct Dog;\nimpl Dog { pub fn new() -> Self { Dog } pub fn run(&self) {} }\npub fn run() {}\n",
        ),
        (
            "src/own_tests.rs",
            "use crate::dog::{self, Dog};\nfn a() { let dog = Dog::new(); dog::run(); dog.run(); }\n",
        ),
    ]);
    assert_has(
        &all.edges(),
        &[
            "src/own_tests.rs::a calls src/dog.rs::run 90",
            "src/own_tests.rs::a calls src/dog.rs::Dog.run 80",
        ],
    );
    assert!(all.open().is_empty(), "{:#?}", all.open());
}

#[test]
fn circles_end() {
    let all = resolved(&[
        (
            "a.ts",
            "export * from './b';\nexport { x } from './b';\nexport class A extends B {}\nimport { B } from './b';\n",
        ),
        (
            "b.ts",
            "export * from './a';\nexport { x } from './a';\nimport { A } from './a';\nexport class B extends A { run() { this.gone(); } }\n",
        ),
        ("c.ts", "import { x, A } from './a';\nx(); new A().run();\n"),
        ("a.h", "#include \"b.h\"\ntypedef struct_b struct_a;\n"),
        ("b.h", "#include \"a.h\"\ntypedef struct_a struct_b;\n"),
        (
            "c.c",
            "#include \"a.h\"\nvoid f(struct_a *x) { x->run(); }\nvoid run(void) {}\n",
        ),
        ("m/__init__.py", "from .n import *\nfrom .n import y\n"),
        ("m/n.py", "from . import *\nfrom . import y\ny()\n"),
        (
            "src/lib.rs",
            "pub use self::a::*;\npub mod a { pub use super::*; pub fn f() { g(); } }\n",
        ),
    ]);
    assert_has(&all.edges(), &["c.ts calls b.ts::B.run 80"]);
}

#[test]
fn python_finds_modules_packages_and_parents() {
    let all = resolved(&[
        (
            "src/shop/__init__.py",
            "from .store import Store as Shelf\nfrom .tools import *\n",
        ),
        (
            "src/shop/store.py",
            "from .base import Base

class Store(Base):
    def __init__(self, size: int):
        super().__init__()
        self.size = size

    def put(self, item):
        self.check(item)
        return self.size
",
        ),
        (
            "src/shop/base.py",
            "class Base:\n    def __init__(self):\n        pass\n\n    def check(self, item):\n        pass\n",
        ),
        ("src/shop/tools.py", "def helper():\n    pass\n"),
        (
            "tests/test_shop.py",
            "import shop.tools
from shop import Shelf, helper
from shop import base as other
import json

def test_all():
    helper()
    shelf = Shelf(3)
    shelf.put(1)
    shelf.check(1)
    shop.tools.helper()
    other.Base()
    json.dumps(1)
    print(1)

def fake(helper):
    helper()
",
        ),
        ("json_tools/print.py", "def print():\n    pass\n"),
    ]);
    let edges = all.edges();
    assert_has(
        &edges,
        &[
            "src/shop/store.py::Store extends src/shop/base.py::Base 90",
            "src/shop/store.py::Store.__init__ calls src/shop/base.py::Base.__init__ 80",
            "src/shop/store.py::Store.put calls src/shop/base.py::Base.check 80",
            "src/shop/store.py::Store.put accesses src/shop/store.py::Store.size 80",
            "src/shop/__init__.py imports src/shop/store.py 100",
            "tests/test_shop.py imports src/shop/base.py 100",
            "tests/test_shop.py imports module:json 100",
            "tests/test_shop.py::test_all calls src/shop/tools.py::helper 90",
            "tests/test_shop.py::test_all calls src/shop/store.py::Store 90",
            "tests/test_shop.py::test_all calls src/shop/store.py::Store.__init__ 80",
            "tests/test_shop.py::test_all calls src/shop/store.py::Store.put 80",
            "tests/test_shop.py::test_all calls src/shop/base.py::Base.check 80",
            "tests/test_shop.py::test_all calls src/shop/base.py::Base 90",
        ],
    );
    assert_none(&edges, &["fake"]);
    assert!(all.users("json_tools/print.py::print").is_empty());
    assert!(all.open().is_empty(), "{:#?}", all.open());
    let names = all
        .graph
        .names_of(&all.scan, all.node("src/shop/store.py::Store"));
    assert_eq!(names, ["Shelf", "Store"]);
}

#[test]
fn go_sees_its_package_and_follows_modules() {
    let all = resolved(&[
        ("go.mod", "module example.org/shop // own\n\ngo 1.24\n"),
        (
            "store/store.go",
            "package store

type Store struct {
	Base
	db   *Conn
	size int
}

type Base struct{}

func (b *Base) Close() error { return nil }
func (s *Store) Put(item string) (int, error) { s.size++; return s.size, nil }
func New() (*Store, error) { return &Store{db: db, size: 1}, nil }
",
        ),
        (
            "store/conn.go",
            "package store\n\ntype Conn struct{}\n\nvar db = &Conn{}\n\nfunc reset() { New() }\n",
        ),
        (
            "main.go",
            "package main

import (
	\"fmt\"

	\"example.org/shop/store\"
)

type Shelf interface {
	Put(item string) (int, error)
	Close() error
}

func main() {
	s, err := store.New()
	s.Put(\"x\")
	s.Close()
	s.Base.Close()
	fmt.Println(err, store.Store{})
	use(s)
}

func use(shelf Shelf) { shelf.Close() }
",
        ),
        (
            "other/other.go",
            "package other\n\ntype Server struct{ db int }\n",
        ),
        (
            "other/make.go",
            "package other\n\nvar db = 1\n\nfunc Make() Server { return Server{db: 2} }\n",
        ),
    ]);
    let edges = all.edges();
    assert_has(
        &edges,
        &[
            "main.go imports store/store.go 100",
            "main.go imports store/conn.go 100",
            "main.go imports module:fmt 100",
            "main.go::main calls store/store.go::New 90",
            "main.go::main calls store/store.go::Store.Put 80",
            "main.go::main calls store/store.go::Base.Close 80",
            "main.go::main calls main.go::use 95",
            "main.go::use calls main.go::Shelf.Close 80",
            "store/conn.go::reset calls store/store.go::New 95",
            "store/store.go::Store extends store/store.go::Base 95",
            "store/store.go::Store implements main.go::Shelf 50",
            "store/store.go::Store.Put method_implements main.go::Shelf.Put 50",
            "store/store.go::New accesses store/conn.go::db 95",
            "store/store.go::New accesses store/store.go::Store.db 80",
            "other/make.go::Make accesses other/other.go::Server.db 80",
        ],
    );
    // The key `db` is the field of `Server`, and not the variable beside it.
    assert!(all.users("other/make.go::db").is_empty(), "{edges:#?}");
    assert!(all.open().is_empty(), "{:#?}", all.open());
}

#[test]
fn rust_follows_modules_crates_and_traits() {
    let all = resolved(&[
        ("Cargo.toml", "[workspace]\nmembers = [\"core\", \"app\"]\n"),
        ("core/Cargo.toml", "[package]\nname = \"shop-core\"\n"),
        (
            "core/src/lib.rs",
            "pub mod store;
mod tools;
pub use store::Store as Shelf;
pub use tools::*;
pub trait Sell { fn sell(&self); fn twice(&self) { self.sell(); } }
pub(crate) fn inner() {}
",
        ),
        (
            "core/src/store/mod.rs",
            "use crate::Sell;
use super::inner;
mod disk;
pub struct Store { pub disk: disk::Disk }
impl Store {
    pub fn new() -> Self { inner(); Self { disk: disk::Disk::open() } }
    pub fn save(&self) { self.disk.write(); }
}
impl Sell for Store { fn sell(&self) { self.save(); } }
",
        ),
        (
            "core/src/store/disk.rs",
            "pub struct Disk;\nimpl Disk { pub fn open() -> Disk { Disk } pub fn write(&self) {} }\n",
        ),
        ("core/src/tools.rs", "pub fn helper() {}\n"),
        (
            "app/Cargo.toml",
            "[package]\nname = \"app\"\n\n[dependencies]\nown = { path = \"../core\", package = \"shop-core\" }\nserde = \"1\"\n",
        ),
        (
            "app/src/main.rs",
            "use own::{Sell, Shelf, helper};
use std::fs;
fn main() {
    let shelf = Shelf::new();
    shelf.sell();
    shelf.twice();
    helper();
    own::store::Store::new();
    fs::read(\"x\");
    serde::save();
    let text = String::new();
    text.write();
}
mod tests { fn helper() {} fn run() { helper(); } }
",
        ),
    ]);
    let edges = all.edges();
    assert_has(
        &edges,
        &[
            "core/src/lib.rs imports core/src/store/mod.rs 100",
            "core/src/store/mod.rs imports core/src/store/disk.rs 100",
            "core/src/store/mod.rs imports core/src/lib.rs 100",
            "app/src/main.rs imports core/src/lib.rs 100",
            "app/src/main.rs imports module:std 100",
            "core/src/store/mod.rs::Store implements core/src/lib.rs::Sell 90",
            "core/src/store/mod.rs::Store.sell method_implements core/src/lib.rs::Sell.sell 80",
            "core/src/store/mod.rs::Store.new calls core/src/lib.rs::inner 90",
            "core/src/store/mod.rs::Store.new calls core/src/store/disk.rs::Disk.open 80",
            "core/src/store/mod.rs::Store.save calls core/src/store/disk.rs::Disk.write 80",
            "core/src/store/mod.rs::Store.sell calls core/src/store/mod.rs::Store.save 80",
            "core/src/lib.rs::Sell.twice calls core/src/lib.rs::Sell.sell 80",
            "app/src/main.rs::main calls core/src/store/mod.rs::Store.new 80",
            "app/src/main.rs::main calls core/src/store/mod.rs::Store.sell 80",
            "app/src/main.rs::main calls core/src/lib.rs::Sell.twice 80",
            "app/src/main.rs::main calls core/src/tools.rs::helper 90",
            "app/src/main.rs::tests.run calls app/src/main.rs::tests.helper 95",
        ],
    );
    assert_none(&edges, &["main calls", "Disk.write"]);
    assert!(all.open().is_empty(), "{:#?}", all.open());
}

#[test]
fn java_follows_packages_and_overloads() {
    let all = resolved(&[
        (
            "a/Base.java",
            "package org.a;
public class Base {
  protected int count;
  public static int limit = 1;
  protected void log(String a) {}
  public Base(int count) {}
}
",
        ),
        (
            "a/Seller.java",
            "package org.a;\npublic interface Seller { void sell(Item item); }\n",
        ),
        (
            "a/Item.java",
            "package org.a;\npublic class Item { void show() {} void show(int a) {} void take(int a) {} void take(String a) {} }\n",
        ),
        (
            "b/Shop.java",
            "package org.b;
import org.a.*;
import static org.a.Base.limit;
import java.util.List;
public class Shop extends Base implements Seller {
  private List<Item> items;
  public Shop() { super(1); }
  public void sell(Item item) {
    item.show(1);
    item.take(x);
    log(\"a\");
    count = limit;
    items.size();
    new Item();
    org.a.Base.limit = 2;
  }
}
",
        ),
    ]);
    let edges = all.edges();
    assert_has(
        &edges,
        &[
            "b/Shop.java imports a/Base.java 100",
            "b/Shop.java imports a/Item.java 100",
            "b/Shop.java imports module:java.util.List 100",
            "b/Shop.java::Shop extends a/Base.java::Base 90",
            "b/Shop.java::Shop implements a/Seller.java::Seller 90",
            "b/Shop.java::Shop.sell method_implements a/Seller.java::Seller.sell 80",
            "b/Shop.java::Shop.Shop calls a/Base.java::Base.Base 80",
            "b/Shop.java::Shop.sell calls a/Item.java::Item.show~2 80",
            "b/Shop.java::Shop.sell calls a/Base.java::Base.log 80",
            "b/Shop.java::Shop.sell accesses a/Base.java::Base.count 80",
            "b/Shop.java::Shop.sell accesses a/Base.java::Base.limit 90",
            "b/Shop.java::Shop.sell calls a/Item.java::Item 90",
            "a/Seller.java::Seller.sell accesses a/Item.java::Item 95",
        ],
    );
    assert_none(&edges, &["calls", "Item.show 80"]);
    assert_eq!(
        all.open(),
        [
            "b/Shop.java::Shop.sell calls take: many_symbols [a/Item.java::Item.take, a/Item.java::Item.take~2]"
        ]
    );
}

#[test]
fn c_calls_lead_to_the_one_definition() {
    let all = resolved(&[
        (
            "include/list.h",
            "typedef struct list { int size; } list;\nint add(list *to);\nint gone(void);\n#define MAX 3\n",
        ),
        (
            "src/list.c",
            "#include \"list.h\"\n#include <stdio.h>\nint add(list *to) { to->size = MAX; return helper(); }\nstatic int helper(void) { return 1; }\n",
        ),
        (
            "src/main.c",
            "#include \"../include/list.h\"\nint main(void) { list l; add(&l); gone(); only(); helper(); printf(\"add()\"); return l.size; }\n",
        ),
        ("src/only.c", "int only(void) { return 2; }\n"),
        ("src/twice.c", "int twice(void) { return 2; }\n"),
        (
            "old/twice.c",
            "int twice(void) { return 2; }\nint old(void) { return twice(); }\n",
        ),
        ("src/use.c", "int use(void) { return twice(); }\n"),
        (
            "cpp/shop.hpp",
            "namespace market { class Shop { public: Shop(int a); void sell(); int size; }; void free_one(); }\n",
        ),
        (
            "cpp/shop.cpp",
            "#include \"shop.hpp\"\nvoid market::Shop::sell() { size = 1; }\nvoid run() { market::Shop shop(1); shop.sell(); market::free_one(); new market::Shop(1); }\n",
        ),
    ]);
    let edges = all.edges();
    assert_has(
        &edges,
        &[
            "src/list.c imports include/list.h 100",
            "src/list.c imports module:stdio.h 100",
            "src/main.c::main calls src/list.c::add 90",
            "src/main.c::main calls include/list.h::gone 90",
            "src/main.c::main calls src/only.c::only 50",
            "src/main.c::main accesses include/list.h::list.size 80",
            "src/list.c::add accesses include/list.h::MAX 90",
            "src/list.c::add calls src/list.c::helper 95",
            "old/twice.c::old calls old/twice.c::twice 95",
            "cpp/shop.cpp::run calls cpp/shop.cpp::Shop.sell 80",
            "cpp/shop.cpp::run calls cpp/shop.hpp::market.free_one 90",
            "cpp/shop.cpp::run calls cpp/shop.hpp::market.Shop 90",
        ],
    );
    // `helper` is `static`: another file cannot mean it.
    assert_none(&edges, &["main calls", "helper"]);
    assert_has(
        &all.open(),
        &["src/use.c::use calls twice: many_symbols [old/twice.c::twice, src/twice.c::twice]"],
    );
}

#[test]
fn ruby_follows_requires_and_open_classes() {
    let all = resolved(&[
        (
            "lib/base.rb",
            "module Shop\n  class Base\n    def check; end\n  end\nend\n",
        ),
        (
            "lib/more.rb",
            "module Shop\n  class Base\n    def more; end\n  end\nend\n",
        ),
        (
            "lib/shop.rb",
            "require 'base'\nrequire_relative 'more'\nrequire 'json'\nmodule Shop\n  class Store < Base\n    def sell\n      check\n      more\n      helper(1)\n      @items.put(1)\n      JSON.parse(1)\n    end\n    def put(a); end\n  end\nend\n",
        ),
        ("lib/tools.rb", "def helper(a); end\n"),
    ]);
    let edges = all.edges();
    assert_has(
        &edges,
        &[
            "lib/shop.rb imports lib/base.rb 100",
            "lib/shop.rb imports lib/more.rb 100",
            "lib/shop.rb imports module:json 100",
            "lib/shop.rb::Shop.Store extends lib/base.rb::Shop.Base 90",
            "lib/shop.rb::Shop.Store.sell calls lib/base.rb::Shop.Base.check 80",
            "lib/shop.rb::Shop.Store.sell calls lib/more.rb::Shop.Base.more 80",
            "lib/shop.rb::Shop.Store.sell calls lib/tools.rb::helper 50",
        ],
    );
    assert_eq!(
        all.open(),
        ["lib/shop.rb::Shop.Store.sell calls put: unknown_receiver [lib/shop.rb::Shop.Store.put]"]
    );
}

#[test]
fn sql_links_follow_files_and_new_names() {
    let all = resolved(&[
        (
            "db/1.sql",
            "CREATE TABLE Users (id INT);\nCREATE TABLE log (id INT, user INT REFERENCES users(id));\n",
        ),
        (
            "db/2.sql",
            "CREATE TABLE __new_users (id INT);\nINSERT INTO __new_users SELECT * FROM users;\nDROP TABLE users;\nALTER TABLE __new_users RENAME TO users;\nALTER TABLE log RENAME TO events;\n",
        ),
        (
            "db/3.sql",
            "CREATE INDEX a ON users (id);\nCREATE VIEW v AS SELECT * FROM main.events;\n",
        ),
        ("other/1.sql", "CREATE TABLE users (id INT);\n"),
        ("third/1.sql", "ALTER TABLE users ADD COLUMN a INT;\n"),
        ("code.ts", "export function users() {}\nlog();\n"),
    ]);
    assert_eq!(
        all.edges(),
        [
            "db/2.sql accesses db/1.sql::table:Users 90",
            "db/2.sql accesses db/1.sql::table:log 90",
            "db/2.sql accesses db/2.sql::table:__new_users 95",
            "db/1.sql::table:log accesses db/1.sql::table:Users 95",
            "db/3.sql::index:a accesses db/1.sql::table:Users 90",
            "db/3.sql::view:v queries db/1.sql::table:log 90",
        ]
    );
    assert_eq!(
        all.open(),
        [
            "third/1.sql accesses users: many_symbols [db/1.sql::table:Users, other/1.sql::table:users]"
        ]
    );
}

#[test]
fn nobody_is_only_said_when_everything_was_read() {
    let clear = [(
        "a.ts",
        "export function target() {}\nexport function other() { return 1; }\n",
    )];
    let check = |more: &[(&'static str, &'static str)]| {
        let mut files = clear.to_vec();
        files.extend(more);
        let all = resolved(&files);
        let doubts = all.graph.doubts(&all.scan, all.node("a.ts::target"));
        (all.users("a.ts::target"), doubts)
    };
    let (users, doubts) = check(&[("b.ts", "// target\nconst a = 'the target';\n")]);
    assert!(
        users.is_empty() && doubts.is_clear(),
        "{users:?} {doubts:?}"
    );
    for (path, source) in [
        // Broken, without a reader, without a binding, from a module that is not
        // there, and behind a module that was not read whole.
        ("b.ts", "const = ;\ntarget();\n"),
        (
            "b.svelte",
            "<script>import { target } from './a'; target();</script>",
        ),
        ("b.ts", "target();\n"),
        ("b.ts", "import { target } from './gone';\ntarget();\n"),
        ("b.ts", "function f(x) { x.target(); }\n"),
        ("b.ts", "const handlers = ['a.target'];\n"),
        ("Makefile", "all: target\n"),
    ] {
        let (users, doubts) = check(&[(path, source)]);
        assert!(!users.is_empty() || !doubts.is_clear(), "{path}: {source}");
    }
}

#[test]
fn other_names_of_a_symbol_are_asked_too() {
    let all = resolved(&[
        (
            "lib/foo.ts",
            "export default class Foo { constructor() {} }\nexport function inner() {}\n",
        ),
        ("lib/index.ts", "export { inner as outer } from './foo';\n"),
        (
            "broken.ts",
            "import Bar from './lib/foo';\nimport { outer } from './lib';\nconst = ;\n",
        ),
    ]);
    let broken = all
        .scan
        .files
        .iter()
        .position(|file| file.path == "broken.ts");
    let broken = broken.unwrap() as u32;
    for id in [
        "lib/foo.ts::Foo",
        "lib/foo.ts::Foo.constructor",
        "lib/foo.ts::inner",
    ] {
        let doubts = all.graph.doubts(&all.scan, all.node(id));
        assert!(doubts.files.contains(&broken), "{id}: {doubts:?}");
    }
    let names = all
        .graph
        .names_of(&all.scan, all.node("lib/foo.ts::Foo.constructor"));
    assert_eq!(names, ["Foo", "constructor", "default", "foo"]);
}

#[test]
fn members_that_are_called_through_a_parent_are_not_denied() {
    let all = resolved(&[
        (
            "a.ts",
            "import { Far } from 'far';
export interface Runs { run(): void }
export class One implements Runs { run() {} }
export class Two { run() {} }
export class Three extends Far { stop() {} }
export function start(x: Runs) { x.run(); }
",
        ),
        ("a.h", "int add(int a);\n"),
        ("a.c", "int add(int a) { return a; }\n"),
        ("b.c", "#include \"a.h\"\nint b(void) { return add(1); }\n"),
    ]);
    let doubts = |id: &str| all.graph.doubts(&all.scan, all.node(id));
    let promise = all.node("a.ts::Runs.run");
    assert_eq!(doubts("a.ts::One.run").through, [promise]);
    assert_eq!(doubts("a.ts::Two.run").through, [promise]);
    assert!(doubts("a.ts::Three.stop").has_outside_parent);
    assert_eq!(
        all.users("a.ts::Runs.run"),
        ["a.ts::One.run method_implements", "a.ts::start calls"]
    );
    assert_eq!(doubts("a.h::add").through, [all.node("a.c::add")]);
}
