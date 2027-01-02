//! TypeScript, TSX and JavaScript: symbols, names and references.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

const STORE: &str = r#"import { EventEmitter } from 'events';
import main, { target as alias, type Shape } from './api';
import * as space from './space.js';
import type { Only } from './types';
import './effect';
import old = require('old');
const { join: joined, sep } = require('node:path');

/** Says hello. More text. */
export const greet = (name: string): string => alias(name);

/** The store. */
@sealed
export class Store<T> extends EventEmitter implements Shape, space.Other<T> {
  /** Items by key. */
  private readonly items: Map<string, T> = new Map();
  #secret = 1;
  handler = () => this.flush();
  constructor(private readonly clock: Clock, size = 10) {
    super();
    this.items.clear();
  }
  get size(): number { return this.items.size; }
  set size(value: number) { this.limit = value; }
  find(key: string): T;
  find(key: number): T;
  /** Finds one. */
  find(key: unknown): T { return this.clock.now(key, ...rest); }
  private flush(): void { space.run(); }
}

export interface Box extends Shape { width: number; open(by: string): void; }
type Id = string | number;
export type { Id };
export enum Color { Red, Green }
declare function load(a: string): void;
declare function load(a: number): void;
namespace Inner { export function deep() {} const hidden = 1; }
"#;

#[test]
fn typescript_gives_symbols_with_stable_names() {
    let file = read("store.ts", STORE);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+function greet",
            "+class Store",
            "property Store.items",
            "property Store.#secret",
            "+method Store.handler",
            "+constructor Store.constructor",
            "property Store.clock",
            "+method Store.size",
            "+method Store.size~2",
            "+method Store.find",
            "method Store.flush",
            "+interface Box",
            "+property Box.width",
            "+method Box.open",
            "+type_alias Id",
            "+enum Color",
            "+constant Color.Red",
            "+constant Color.Green",
            "function load",
            "namespace Inner",
            "+function Inner.deep",
            "constant Inner.hidden",
        ]
    );
    let doc = |name| symbol(facts, name).doc.map(|doc| facts.name(doc));
    assert_eq!(doc("greet"), Some("Says hello."));
    assert_eq!(doc("Store"), Some("The store."));
    assert_eq!(doc("Store.items"), Some("Items by key."));
    assert_eq!(doc("Store.find"), Some("Finds one."));
    assert_eq!(doc("Store.flush"), None);

    let greet = symbol(facts, "greet");
    assert_eq!((greet.start_line, greet.end_line), (10, 10));
    assert_eq!(greet.params.len(), 1);
    assert_eq!(facts.name(greet.params[0].name), "name");
    assert_eq!(
        greet.return_type.map(|text| facts.name(text)),
        Some("string")
    );
    let find = symbol(facts, "Store.find");
    let signature = &STORE[find.start as usize..find.body_start as usize];
    assert_eq!(signature, "find(key: unknown): T ");
    assert_eq!(facts.symbol_id("src/store.ts", 1), "src/store.ts::Store");
}

#[test]
fn typescript_lists_imports_parents_and_exports() {
    let file = read("store.ts", STORE);
    let facts = facts(&file);
    assert_eq!(
        imports(facts),
        [
            "named events#EventEmitter as EventEmitter",
            "named ./api#default as main",
            "named ./api#target as alias",
            "type_only ./api#Shape as Shape",
            "named ./space.js#* as space",
            "type_only ./types#Only as Only",
            "side_effect ./effect#- as -",
            "require old#* as old",
            "require node:path#join as joined",
            "require node:path#sep as sep",
        ]
    );
    assert_eq!(
        parents(facts),
        [
            "Store extends EventEmitter = import events#EventEmitter",
            "Store implements Shape = import ./api#Shape",
            "Store implements space.Other = import ./space.js#*",
            "Box extends Shape = import ./api#Shape",
        ]
    );
    let source = "export { a, b as c } from './x';\nexport * from './y';\nexport * as z from './z';\n\
                  const own = 1;\nexport { own as shown };\nexport default class {}\n";
    let file = read("index.ts", source);
    let facts = common::facts(&file);
    assert_eq!(
        exports(facts),
        [
            "a = a from ./x",
            "c = b from ./x",
            "* = * from ./y",
            "z = * from ./z",
            "shown = own from -",
            "default = default from -",
        ]
    );
    assert_eq!(symbols(facts), ["+constant own", "+class default"]);
}

#[test]
fn typescript_binds_calls_and_accesses() {
    let file = read("store.ts", STORE);
    let facts = facts(&file);
    assert_has(
        &calls(facts),
        &[
            "greet > alias(1) free = import ./api#target",
            "file > Map(0) constructor = ?",
            "Store.handler > [this].flush(0) member = own Store",
            "Store.constructor > [super].constructor(0) member = own Store",
            "Store.constructor > [this.items].clear(0) member = own Store",
            "Store.find > [this.clock].now(..) member = own Store",
            "Store.flush > [space].run(0) member = import ./space.js#*",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "Store.size > read [this.items].size = own Store",
            "Store.size > read [this].items = own Store",
            "Store.size~2 > write [this].limit = own Store",
        ],
    );
    let items = symbol(facts, "Store.items").value_type.unwrap();
    assert_eq!(
        (word(&items.origin).as_str(), facts.name(items.name)),
        ("written", "Map")
    );
}

#[test]
fn local_names_hide_imports() {
    let source = "import { taken } from './real';
function mocked() { const taken = fake(); return taken('mock'); }
function check(taken) { return taken('parameter'); }
function run({ value: taken }, [item]) { item(); return taken; }
function loops(list) { for (const taken of list) { taken(); } taken('outside'); }
function lifted() { { var late = () => 1; } return late(); }
function caught() { try { taken('try'); } catch ({ taken }) { taken('catch'); } }
function first() { function local() {} return local(); }
function second() { function local() {} return local(); }
function twice() {} function twice() {} twice();
";
    let file = read("scope.ts", source);
    let facts = facts(&file);
    let calls = calls(facts);
    assert_has(
        &calls,
        &[
            "mocked > taken(1) free = variable",
            "check > taken(1) free = parameter",
            "run > item(0) free = parameter",
            "loops > taken(0) free = variable",
            "loops > taken(1) free = import ./real#taken",
            "lifted > late(0) free = lifted.late",
            "caught > taken(1) free = import ./real#taken",
            "caught > taken(1) free = catch",
            "first > local(0) free = first.local",
            "second > local(0) free = second.local",
            "file > twice(0) free = one of twice, twice~2",
        ],
    );
    // A pattern reads what it takes out of a value.
    assert_eq!(
        accesses(facts),
        [
            "run > read [()].value = expression",
            "caught > read [()].taken = expression",
        ]
    );
}

#[test]
fn functions_in_objects_and_without_a_name_have_an_owner() {
    let source = "const auth = {
  hooks: { beforeCreate: async (input) => check(input.name) },
  'on.load~2': function () {},
  inspect() { return [() => one(), () => two()]; },
};
list.map((x) => x.id);
export default { setup() {} };
app.use = function use() { inner(); };
function outer() { if (a) { function helper() {} } else { function helper() {} } }
Shape.prototype.area = function () {};
";
    let file = read("auth.ts", source);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "constant auth",
            "function auth.hooks.beforeCreate",
            "function auth.on%2Eload%7E2",
            "function auth.inspect",
            "function auth.inspect.<anon#1>",
            "function auth.inspect.<anon#2>",
            "function <anon#1>",
            "+function default.setup",
            "function app.use",
            "function outer",
            "function outer.helper",
            "function outer.helper~2",
            "method Shape.area",
        ]
    );
    assert_has(
        &calls(facts),
        &[
            "auth.hooks.beforeCreate > check(1) free = ?",
            "auth.inspect.<anon#2> > two(0) free = ?",
            "app.use > inner(0) free = ?",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "auth.hooks.beforeCreate > read [input].name = parameter",
            "<anon#1> > read [x].id = parameter",
        ],
    );
}

#[test]
fn ids_stay_when_other_code_above_changes() {
    let above = "/* \u{1F331} */ import z from 'z';\nfunction unrelated() { [1].map(() => 2); }\n";
    let before = read("auth.ts", STORE);
    let after = read("auth.ts", &format!("{above}{STORE}"));
    let after_names = symbols(facts(&after));
    for name in symbols(facts(&before)) {
        assert!(after_names.contains(&name), "{name}");
    }
}

#[test]
fn receivers_say_what_is_known_about_their_type() {
    let source = "function run(store: Store, other = new Other()) {
  const made = new Made(); const given = build(); let cast = x as Cast;
  store.a(); other.b(); made.c(); given.d(); cast.e(); build().f(); new Made().g();
  (await load()).h(); items[0].i(); table[key](); table['named'](); store!.j();
}
";
    let file = read("types.ts", source);
    let facts = facts(&file);
    assert_has(
        &calls(facts),
        &[
            "run > [store: written Store].a(0) member = parameter",
            "run > [other: constructed Other].b(0) member = parameter",
            "run > [made: constructed Made].c(0) member = variable",
            "run > [given: returned build].d(0) member = variable",
            "run > [cast: written Cast].e(0) member = variable",
            "run > [(): returned build].f(0) member = expression",
            "run > [(): constructed Made].g(0) member = expression",
            "run > [(): returned load].h(0) member = expression",
            "run > [()].i(0) member = expression",
            "run > [table].named(0) member = ?",
            "run > [store: written Store].j(0) member = parameter",
        ],
    );
    assert_eq!(facts.dynamic_calls, 1);
}

#[test]
fn patterns_read_the_properties_they_take_out() {
    let source = "const { a, b: { c }, 'd': [e] } = space;
function run({ f = 1, ...rest }: Box, g: T) {}
function typed<T>(h: T) { h.i(); }
";
    let file = read("take.ts", source);
    let facts = facts(&file);
    let found = accesses(facts);
    assert_has(
        &found,
        &[
            "file > read [space].a = ?",
            "file > read [space].b = ?",
            "file > read [()].c = expression",
            "file > read [space].d = ?",
            "run > read [(): written Box].f = expression",
        ],
    );
    assert_eq!(found.len(), 5, "{found:#?}");
    // A type parameter is no type of this name elsewhere.
    let hint = facts.calls[0].receiver.unwrap().type_hint.unwrap();
    assert_eq!(binding(facts, hint.binding), "type_parameter");
}

#[test]
fn places_are_utf16_units() {
    let source = "const emoji = '\u{1F600}'; target(1);\n  target(2);\n";
    let file = read("place.ts", source);
    let call = &facts(&file).calls[0];
    assert_eq!((call.place.start, call.place.end), (20, 29));
    assert_eq!((call.place.line, call.place.column), (1, 20));
    let call = &facts(&file).calls[1];
    assert_eq!((call.place.line, call.place.column), (2, 2));
}

#[test]
fn an_awaited_generic_call_is_a_call() {
    let file = read(
        "a.ts",
        "async function run() { await load<Item>(1); await api.get<Item>(); }",
    );
    assert_has(
        &calls(facts(&file)),
        &["run > load(1) free = ?", "run > [api].get(0) member = ?"],
    );
}

#[test]
fn components_are_called_by_their_tags() {
    let source = "import { Button } from './button';
const Page = () => <div><Button onClick={() => save()}>x</Button><Menu.Item/></div>;
";
    for path in ["page.tsx", "page.jsx"] {
        let file = read(path, source);
        let calls = calls(facts(&file));
        assert_has(
            &calls,
            &[
                "Page > Button(..) free = import ./button#Button",
                "Page > [Menu].Item(..) member = ?",
                "Page.<anon#1> > save(0) free = ?",
            ],
        );
        assert_eq!(calls.len(), 3, "{calls:#?}");
    }
}

#[test]
fn javascript_modules_of_node_are_read() {
    let source = "'use strict';
const express = require('./lib/express');
const later = await import('./later.js');
class Base { run() { return 1; } count = 0; }
class Child extends Base { async run() { return super.run(); } }
exports = module.exports = create;
function create() { return new Child(); }
module.exports.helper = function () {};
exports.util = express.util;
";
    let file = read("index.js", source);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "class Base",
            "method Base.run",
            "property Base.count",
            "class Child",
            "method Child.run",
            "+function create",
            "+function helper",
        ]
    );
    assert_eq!(
        imports(facts),
        [
            "require ./lib/express#* as express",
            "dynamic ./later.js#* as later"
        ]
    );
    assert_eq!(
        exports(facts),
        [
            "default = create from -",
            "helper = helper from -",
            "util = - from -"
        ]
    );
    assert_has(&parents(facts), &["Child extends Base = Base"]);
    assert_has(
        &calls(facts),
        &[
            "Child.run > [super].run(0) member = own Child",
            "create > Child(0) constructor = Child",
        ],
    );
}

#[test]
fn a_syntax_error_keeps_the_rest_of_the_file() {
    let file = read(
        "broken.ts",
        "function good() { ok(); }\nconst = ;\nfunction also() {}\n",
    );
    assert_eq!(word(&file.status), "failed");
    let reason = file.reason.clone().unwrap();
    assert!(
        reason.starts_with("E_PARSE_SYNTAX") && reason.contains("line 2"),
        "{reason}"
    );
    assert_eq!(
        serde_json::to_value(&file.capabilities.completed).unwrap()[0],
        "file-evidence"
    );
    assert_eq!(file.capabilities.completed.len(), 1);
    assert!(file.partly_read);
    assert_has(&symbols(facts(&file)), &["function good", "function also"]);
    assert_has(&calls(facts(&file)), &["good > ok(0) free = ?"]);
}

#[test]
fn valid_code_that_upstream_rejects_is_read_whole() {
    // One example for each cause that was found in this repository.
    for (cause, code) in [
        (
            "typeof import as type argument",
            "const a = await get<typeof import('./x')>();",
        ),
        (
            "the same over several lines",
            "const a = await get<\n  typeof import(\n    './x'\n  )\n>();",
        ),
        (
            "import type as type argument",
            "const a = get<import('./x').A['b']>();",
        ),
        ("list of an import type", "let a: import('./x').A[];"),
        (
            "member of an import type",
            "let a: import('./x').A['b'] = c;",
        ),
        (
            "cast to a list of an import type",
            "const a = b as import('./x').A[];",
        ),
        ("variable named using", "expect(using).toEqual(['a']);"),
        (
            "comparison before a loop body",
            "for (let i = 0; i < a.length; i += size) { b(i); }",
        ),
        (
            "labels in a readonly tuple",
            "let a: readonly (readonly [number: number, head: string])[];",
        ),
        ("zero byte in a template", "const a = `${b}\0${c}`;"),
        ("zero byte in a text", "const a = 'b\0';"),
        (
            "text that only a tag can read",
            "const a = String.raw`\\u \\x`;",
        ),
        ("using", "using a = open();"),
        ("satisfies", "const a = { b: 1 } satisfies C;"),
    ] {
        let source = format!("function around() {{\n  before();\n  {code}\n  after();\n}}\n");
        let file = read("valid.ts", &source);
        assert_eq!(word(&file.status), "analyzed", "{cause}: {:?}", file.reason);
        assert!(!file.partly_read, "{cause}");
        let calls = calls(facts(&file));
        assert_has(
            &calls,
            &["around > before(0) free = ?", "around > after(0) free = ?"],
        );
    }
    for (cause, code) in [
        ("types of a whole module", "export type * from './x';"),
        (
            "import attributes",
            "import a from './a.json' with { type: 'json' };",
        ),
        (
            "global without declare",
            "declare module 'm' { global { var a: number; } }",
        ),
        (
            "default signature",
            "export default function (a: string): void;",
        ),
    ] {
        let file = read("valid.ts", code);
        assert_eq!(word(&file.status), "analyzed", "{cause}: {:?}", file.reason);
    }
}

#[test]
fn import_types_are_imports() {
    let source = "let a: import('./x').A[];
let b: typeof import('./y');
let c: import('./z').N.M<import('./w').W>;
";
    let file = read("types.ts", source);
    assert_eq!(
        imports(facts(&file)),
        [
            "type_only ./x#A as -",
            "type_only ./y#* as -",
            "type_only ./z#N as -",
            "type_only ./w#W as -",
        ]
    );
    assert!(accesses(facts(&file)).is_empty());
}

#[test]
fn the_shared_fixture_gives_no_less_than_before() {
    let file = read("sample.ts", &shared_fixture("typescript/sample.ts"));
    let floor = [
        ("enum", 1),
        ("type_alias", 1),
        ("interface", 2),
        ("class", 4),
        ("property", 5),
        ("constructor", 3),
        ("method", 12),
        ("function", 3),
    ];
    assert_floor(facts(&file), &floor, 3, 4);
}
