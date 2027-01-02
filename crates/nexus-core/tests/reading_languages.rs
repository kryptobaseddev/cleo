//! Findings of the second reader: each test states what should hold.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used, clippy::all)]

mod common;

use std::fmt::Write as _;

use common::*;

struct Case {
    name: &'static str,
    path: &'static str,
    source: &'static str,
    /// Lines that must be there: first letter of the list, then the line.
    has: &'static [&'static str],
    /// Lines that must not be there.
    not: &'static [&'static str],
}

fn lines(file: &nexus_core::ScannedFile) -> Vec<String> {
    let Some(facts) = file.facts.as_ref() else {
        return vec![format!("! no facts: {:?}", file.reason)];
    };
    let mut all = vec![format!(
        "! {:?} {}",
        file.status,
        file.reason.as_deref().unwrap_or("")
    )];
    for (mark, list) in [
        ("s", symbols(facts)),
        ("i", imports(facts)),
        ("e", exports(facts)),
        ("h", parents(facts)),
        ("c", calls(facts)),
        ("a", accesses(facts)),
    ] {
        all.extend(list.iter().map(|line| format!("{mark} {line}")));
    }
    if let Some(sql) = &facts.sql {
        for one in &sql.objects {
            all.push(format!(
                "o {} {:?} table {:?}",
                one.part, one.columns, one.table
            ));
        }
        for one in &sql.references {
            let source = one
                .source
                .map_or("file", |at| sql.objects[at as usize].part.as_str());
            all.push(format!(
                "r {source} > {} ({}, {})",
                one.target, one.queries, one.reason
            ));
        }
    }
    all
}

fn check(cases: &[Case]) {
    let mut report = String::new();
    for case in cases {
        let file = read(case.path, case.source);
        let all = lines(&file);
        let mut wrong = Vec::new();
        for one in case.has {
            if !all.iter().any(|line| line == one) {
                wrong.push(format!("MISSING {one}"));
            }
        }
        for one in case.not {
            if all.iter().any(|line| line.starts_with(one)) {
                wrong.push(format!("WRONG {one}"));
            }
        }
        if !all[0].starts_with("! Analyzed") {
            wrong.push(format!("STATUS {}", all[0]));
        }
        let mut names: Vec<String> = file
            .facts
            .iter()
            .flat_map(|facts| (0..facts.symbols.len()).map(|at| facts.qualified_name(at as u32)))
            .collect();
        names.sort_unstable();
        for two in names.windows(2).filter(|two| two[0] == two[1]) {
            wrong.push(format!("SAME ID {}", two[0]));
        }
        let mark = if wrong.is_empty() { "ok" } else { "FAULT" };
        let _ = writeln!(report, "=== {mark} {} ({})", case.name, case.path);
        for one in wrong {
            let _ = writeln!(report, "  ## {one}");
        }
        for one in all {
            let _ = writeln!(report, "  {one}");
        }
    }
    println!("{report}");
    let faults = report.matches("=== FAULT").count();
    assert_eq!(faults, 0, "{faults} of {} snippets", cases.len());
}

#[test]
fn reading_typescript() {
    check(&[
        Case {
            name: "static member added to a function that owns one of this name",
            path: "a.js",
            source: "function Foo() { function bar() {} return bar; }\nFoo.bar = function () { one(); };\nclass Baz { run() {} }\nBaz.prototype.run = function () { two(); };\n",
            has: &[],
            not: &[],
        },
        Case {
            name: "value and type of one name",
            path: "a.ts",
            source: "import { z } from 'zod';\nexport const User = z.object({ id: z.string() });\nexport type User = z.infer<typeof User>;\nexport function load(x: unknown) { return User.parse(x); }\n",
            has: &["s +function load", "c load > [User].parse(1) member = User"],
            not: &[],
        },
        Case {
            name: "function with a namespace",
            path: "a.ts",
            source: "function make() {}\nnamespace make { export const level = 1; export function reset() {} }\nmake();\nmake.reset();\n",
            has: &["c file > make(0) free = make"],
            not: &["c file > make(0) free = one of"],
        },
        Case {
            name: "react",
            path: "a.tsx",
            source: "import React, { useState, memo } from 'react';\nimport { api } from './api';\ninterface Props { id: string; onDone?: () => void }\nexport const Row = memo(function Row({ id, onDone }: Props) {\n  const [open, setOpen] = useState(false);\n  const save = async () => { await api.save(id); onDone?.(); setOpen(!open); };\n  return <button onClick={save}>{open ? <Inner id={id} /> : null}</button>;\n});\nfunction Inner({ id }: Props) { return <>{id}</>; }\n",
            has: &["s function Inner", "s property Props.id"],
            not: &[],
        },
        Case {
            name: "express and callbacks",
            path: "a.ts",
            source: "import express from 'express';\nimport { find } from './store';\nconst app = express();\napp.get('/x/:id', async (req, res, next) => {\n  try { res.json(await find(req.params.id)); } catch (error) { next(error); }\n});\nexport default app;\n",
            has: &[
                "c <anon#1> > find(1) free = import ./store#find",
                "c <anon#1> > next(1) free = parameter",
                "e default = app from -",
            ],
            not: &[],
        },
        Case {
            name: "class with abstract, static, generic",
            path: "a.ts",
            source: "export abstract class Repo<T extends { id: string }> {\n  static #count = 0;\n  protected abstract table(): string;\n  static create<U>(this: new () => U): U { return new this(); }\n  async *all(): AsyncGenerator<T> { yield* this.page(0); }\n  protected page(at: number): T[] { Repo.#count++; return []; }\n}\nexport class Users extends Repo<User> { protected table() { return 'users'; } }\ninterface User { id: string }\n",
            has: &[
                "s +method Repo.table",
                "s +method Repo.create",
                "c Repo.all > [this].page(1) member = own Repo",
                "h Users extends Repo = Repo",
            ],
            not: &[],
        },
        Case {
            name: "types are used in one file",
            path: "a.ts",
            source: "interface Shape { area: number }\ntype Key = 'a' | 'b';\nexport function size(shape: Shape): number { return 1; }\nexport const table: Record<Key, Shape[]> = {} as never;\n",
            has: &["s +function size"],
            not: &[],
        },
        Case {
            name: "enum and its members",
            path: "a.ts",
            source: "export enum Color { Red = 'r', Green = 'g' }\nexport const pick = () => Color.Red;\n",
            has: &["a pick > read [Color].Red = Color"],
            not: &[],
        },
        Case {
            name: "dotted namespace",
            path: "a.ts",
            source: "export namespace A.B { export function f() {} }\nA.B.f();\n",
            has: &["s +function A.B.f"],
            not: &["c file > [A.B].f(0) member = ?"],
        },
        Case {
            name: "reassigned and block variables at the top",
            path: "a.ts",
            source: "let handler: () => void;\nhandler = () => one();\nif (process.env.X) { var late = 1; }\nexport const { a, b: [c] } = load();\nexport let n = 0;\nexport function inc() { n += 1; handler(); delete cache.x; }\n",
            has: &[
                "s +constant a",
                "s +constant c",
                "a inc > readwrite n = n",
                "c inc > handler(0) free = handler",
            ],
            not: &[],
        },
        Case {
            name: "comment of an exported default",
            path: "a.ts",
            source: "/** Doc one. */\nexport default async function main() { const { run } = await import('./run.js'); return run(); }\n/** Doc two. */\n@dec({ a: 1 })\nexport class B {}\n",
            has: &[
                "i dynamic ./run.js#run as run",
                "c main > run(0) free = import ./run.js#run",
            ],
            not: &[],
        },
        Case {
            name: "writes by a pattern",
            path: "a.ts",
            source: "let a = 1; let b = 2;\nexport function swap() { [a, b] = [b, a]; ({ x: a } = load()); for (a of list()) {} }\n",
            has: &["a swap > write a = a", "a swap > write b = b"],
            not: &[],
        },
    ]);
}

#[test]
fn reading_python() {
    check(&[
        Case {
            name: "two modules of one package",
            path: "a.py",
            source: "import xml.dom\nimport xml.sax\n\ndef f():\n    return xml.dom.parse('x')\n",
            has: &["c f > [xml.dom].parse(1) member = import xml.dom#*"],
            not: &[],
        },
        Case {
            name: "dataclass and property",
            path: "a.py",
            source: "from dataclasses import dataclass, field\n\n@dataclass(frozen=True)\nclass Point:\n    x: int\n    y: int = 0\n    tags: list[str] = field(default_factory=list)\n\n    @property\n    def size(self) -> int:\n        return self.x + self.y\n\n    @size.setter\n    def size(self, value):\n        self.x = value\n\n    @classmethod\n    def zero(cls):\n        return cls(0, 0)\n",
            has: &[
                "s +property Point.x",
                "s +method Point.zero",
                "a Point.size > read [self].x = own Point",
            ],
            not: &[],
        },
        Case {
            name: "flask",
            path: "a.py",
            source: "from flask import Flask, request\nfrom .store import find\n\napp = Flask(__name__)\n\n@app.route('/x/<id>', methods=['GET'])\ndef show(id):\n    with open(id) as handle:\n        rows = [find(row) for row in handle if row]\n    return {'rows': rows, **request.args}\n\nif __name__ == '__main__':\n    app.run()\n",
            has: &[
                "c show > find(1) free = import .store#find",
                "c file > [app].run(0) member = app",
            ],
            not: &[],
        },
        Case {
            name: "fallback imports",
            path: "a.py",
            source: "try:\n    import ujson as json\nexcept ImportError:\n    import json\n\ndef dump(x):\n    return json.dumps(x)\n",
            has: &["i named ujson#* as json", "i named json#* as json"],
            not: &[],
        },
        Case {
            name: "new syntax",
            path: "a.py",
            source: "type Pair[T] = tuple[T, T]\n\ndef first[T](pair: Pair[T]) -> T:\n    match pair:\n        case (a, b) if a:\n            return a\n        case {'k': v, **rest}:\n            return v\n        case Point(x=0) | None:\n            pass\n    try:\n        pass\n    except* ValueError as group:\n        raise group\n\nclass Box[T]:\n    pass\n",
            has: &["s +type_alias Pair", "s +function first", "s +class Box"],
            not: &[],
        },
        Case {
            name: "async and nested",
            path: "a.py",
            source: "import asyncio\n\nasync def main():\n    async def work(n):\n        await asyncio.sleep(n)\n    async with lock:\n        await asyncio.gather(*(work(i) for i in range(3)))\n    total = 0\n    def add():\n        nonlocal total\n        total += 1\n    add()\n\nasyncio.run(main())\n",
            has: &[
                "c main > work(1) free = main.work",
                "c main > add(0) free = main.add",
                "c file > main(0) free = main",
            ],
            not: &[],
        },
        Case {
            name: "inheritance and super",
            path: "a.py",
            source: "import abc\nfrom base import Base as B\n\nclass A(B, abc.ABC, metaclass=abc.ABCMeta):\n    kind = 'a'\n    def __init__(self, store: 'Store', *args):\n        super().__init__(*args)\n        self.store = store\n    def go(self):\n        self.store.save(self.kind)\n        return A.kind\n",
            has: &[
                "h A extends B = import base#Base",
                "h A extends abc.ABC = import abc#*",
                "s +property A.store",
                "c A.go > [self.store].save(1) member = own A",
            ],
            not: &[],
        },
        Case {
            name: "module state",
            path: "a.py",
            source: "_cache = {}\nLIMIT = 3\n\ndef put(k, v):\n    global LIMIT\n    _cache[k] = v\n    LIMIT = v\n    del _cache[k]\n\ndef get(k):\n    return _cache.get(k, LIMIT)\n",
            has: &[
                "a put > write LIMIT = LIMIT",
                "c get > [_cache].get(2) member = _cache",
                "a get > read LIMIT = LIMIT",
            ],
            not: &[],
        },
        Case {
            name: "public names",
            path: "a.py",
            source: "__all__ = ('run', '_hidden')\n\ndef run(): pass\ndef _hidden(): pass\ndef __private(): pass\n",
            has: &[
                "s +function run",
                "s +function _hidden",
                "s function __private",
            ],
            not: &[],
        },
        Case {
            name: "walrus, lambda, default",
            path: "a.py",
            source: "import re\nsquare = lambda x: x * x\n\ndef f(text, key=square):\n    if (m := re.match('a', text)):\n        return m.group(0)\n    found = [y for x in text if (y := key(x))]\n    return y, sorted(text, key=lambda t: square(t))\n",
            has: &[
                "s +function square",
                "c f.<anon#1> > square(1) free = square",
                "a f > read square = square",
            ],
            not: &[],
        },
    ]);
}

#[test]
fn reading_rust() {
    check(&[
        Case {
            name: "several traits for one type",
            path: "a.rs",
            source: "use std::fmt;\npub struct A;\nimpl fmt::Display for A { fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { write!(f, \"a\") } }\nimpl fmt::Debug for A { fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { helper(f) } }\nimpl From<u8> for A { fn from(_: u8) -> Self { A } }\nimpl From<u16> for A { fn from(_: u16) -> Self { A } }\nfn helper(f: &mut fmt::Formatter) -> fmt::Result { Ok(()) }\n",
            has: &["c A.fmt~2 > helper(1) free = helper"],
            not: &[],
        },
        Case {
            name: "trait for types without a name",
            path: "a.rs",
            source: "trait Len { fn len(&self) -> usize; }\nimpl Len for [u8] { fn len(&self) -> usize { 0 } }\nimpl Len for (u8, u8) { fn len(&self) -> usize { 2 } }\nfn len() {}\n",
            has: &["s function len"],
            not: &["s function len~"],
        },
        Case {
            name: "module with tests",
            path: "a.rs",
            source: "pub fn run() -> u8 { helper::<u8>(1) }\nfn helper<T>(x: T) -> T { x }\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn works() { assert_eq!(run(), helper(1)); assert!((0..run()).contains(&0)); }\n}\n",
            has: &[
                "c run > helper(1) free = helper",
                "c tests.works > run(..) free = ?",
                "c tests.works > helper(..) free = ?",
            ],
            not: &["c tests.works > [()].run"],
        },
        Case {
            name: "builder and chain",
            path: "a.rs",
            source: "use std::collections::HashMap;\n#[derive(Default)]\npub struct Options { pub depth: usize, names: HashMap<String, u8> }\nimpl Options {\n    pub fn new() -> Self { Self::default() }\n    pub fn depth(mut self, depth: usize) -> Self { self.depth = depth; self }\n    fn has(&self, name: &str) -> bool { self.names.get(name).is_some_and(|n| *n > 0) }\n}\npub fn make() -> Options { Options::new().depth(3) }\n",
            has: &[
                "s +constructor Options.new",
                "s +method Options.depth~2",
                "a Options.depth~2 > write [self].depth = own Options",
                "c make > [Options].new(0) member = Options",
            ],
            not: &[],
        },
        Case {
            name: "enum and match",
            path: "a.rs",
            source: "pub enum Shape { Circle { r: f64 }, Square(f64), Empty }\nimpl Shape {\n    pub const UNIT: f64 = 1.0;\n    pub fn area(&self) -> f64 { match self { Shape::Circle { r } => r * r, Self::Square(a) if *a > 0.0 => square(*a), _ => Self::UNIT } }\n}\nfn square(a: f64) -> f64 { a * a }\nfn all() -> [Shape; 2] { [Shape::Empty, Shape::Square(1.0)] }\n",
            has: &[
                "c Shape.area > square(1) free = square",
                "a Shape.area > read [Self].UNIT = own Shape",
                "a all > read [Shape].Empty = Shape",
            ],
            not: &[],
        },
        Case {
            name: "new syntax",
            path: "a.rs",
            source: "pub async fn a(x: Option<u8>, y: Option<u8>) -> impl Fn() -> u8 + use<> {\n    if let Some(a) = x && let Some(b) = y && a > b { one(); }\n    let f = async |z: u8| two(z);\n    let Some(c) = x else { return || 0 };\n    f(c).await;\n    || 1\n}\nunsafe extern \"C\" { pub safe fn three(x: i32); }\npub const fn four<const N: usize>() -> usize { N }\n",
            has: &[
                "c a > one(0) free = ?",
                "s +function three",
                "s +function four",
            ],
            not: &[],
        },
        Case {
            name: "macros",
            path: "a.rs",
            source: "#[macro_export]\nmacro_rules! my { ($x:expr) => { helper($x) }; }\nfn helper(x: u8) -> u8 { x }\nfn b() { my!(1); println!(\"{}\", self::helper(2)); let v = vec![helper(3); 2]; }\n",
            has: &[
                "s +macro my",
                "c b > my(..) macro = my",
                "c b > helper(..) free = helper",
            ],
            not: &[],
        },
        Case {
            name: "method of a type in another module",
            path: "a.rs",
            source: "pub struct S;\nmod inner {\n    impl super::S { pub fn go(&self) {} }\n    pub struct T;\n    impl T { pub fn go(&self) {} }\n}\nimpl inner::T { pub fn run(&self) { self.go(); } }\n",
            has: &[],
            not: &["s +method super::S.go", "s +method inner::T.run"],
        },
        Case {
            name: "types are used",
            path: "a.rs",
            source: "struct Config { a: u8 }\nfn load(c: &Config) -> Vec<Config> { Vec::new() }\ntype Map = std::collections::HashMap<u8, Config>;\n",
            has: &["s function load"],
            not: &[],
        },
        Case {
            name: "trait with default",
            path: "a.rs",
            source: "pub trait Store: Send + Sync { type Key; const MAX: usize = 1; fn get(&self) -> u8; fn twice(&self) -> u8 { self.get() * 2 } }\npub fn use_it<S: Store>(s: &S) -> u8 { s.twice() }\npub fn dynamic(s: Box<dyn Store<Key = u8>>) { s.get(); }\n",
            has: &[
                "h Store extends Send = ?",
                "c Store.twice > [self].get(0) member = own Store",
                "c use_it > [s: written S].twice(0) member = parameter",
            ],
            not: &[],
        },
    ]);
}

#[test]
fn reading_go() {
    check(&[
        Case {
            name: "table of a test",
            path: "a_test.go",
            source: "package a\n\nimport \"testing\"\n\nvar name = \"x\"\nvar want = 1\n\nfunc TestAdd(t *testing.T) {\n\ttests := []struct {\n\t\tname string\n\t\twant int\n\t}{\n\t\t{name: \"one\", want: 1},\n\t}\n\tfor _, tt := range tests {\n\t\tt.Run(tt.name, func(t *testing.T) { add(tt.want) })\n\t}\n}\n",
            has: &["c TestAdd.<anon#1> > add(1) free = ?"],
            not: &[
                "a TestAdd > read name = name",
                "a TestAdd > read want = want",
            ],
        },
        Case {
            name: "list of structs",
            path: "a.go",
            source: "package a\n\ntype Item struct{ Name string }\n\nvar Name = \"pkg\"\nvar items = []Item{{Name: \"a\"}, {Name: \"b\"}}\nvar byName = map[string]*Item{\"a\": {Name: \"a\"}}\n",
            has: &[],
            not: &["a file > read Name"],
        },
        Case {
            name: "http handler",
            path: "a.go",
            source: "package web\n\nimport (\n\t\"encoding/json\"\n\t\"net/http\"\n\n\t\"github.com/redis/go-redis/v9\"\n)\n\ntype Server struct {\n\tdb *redis.Client\n\tmux *http.ServeMux\n}\n\nfunc NewServer(db *redis.Client) *Server {\n\ts := &Server{db: db}\n\ts.mux.HandleFunc(\"/x\", s.handle)\n\treturn s\n}\n\nfunc (s *Server) handle(w http.ResponseWriter, r *http.Request) {\n\tif err := json.NewEncoder(w).Encode(s.load(r)); err != nil {\n\t\thttp.Error(w, err.Error(), 500)\n\t}\n}\n\nfunc (s *Server) load(r *http.Request) any { return redis.Nil }\n",
            has: &[
                "a NewServer > read [s: constructed Server].handle = variable",
                "c Server.handle > [s: written Server].load(1) member = parameter",
                "a Server.load > read [redis].Nil = import github.com/redis/go-redis/v9#*",
            ],
            not: &[],
        },
        Case {
            name: "const block and iota",
            path: "a.go",
            source: "package a\n\ntype Level int\n\nconst (\n\t// Low is low.\n\tLow Level = iota\n\tHigh\n\tmax = High + 1\n)\n\nfunc (l Level) String() string {\n\tswitch l {\n\tcase Low:\n\t\treturn \"low\"\n\t}\n\treturn \"\"\n}\n",
            has: &[
                "s +constant High",
                "s +method Level.String",
                "a file > read High = High",
                "a Level.String > read Low = Low",
            ],
            not: &[],
        },
        Case {
            name: "generics",
            path: "a.go",
            source: "package a\n\ntype Number interface{ ~int | ~float64 }\n\ntype Set[T comparable] struct{ m map[T]struct{} }\n\nfunc (s *Set[T]) Add(v T) { s.m[v] = struct{}{} }\n\nfunc Map[T, U any](in []T, f func(T) U) []U {\n\tout := make([]U, 0, len(in))\n\tfor _, v := range in {\n\t\tout = append(out, f(v))\n\t}\n\treturn out\n}\n\nfunc use() { _ = Map[int, string](nil, nil); s := &Set[int]{}; s.Add(1) }\n",
            has: &[
                "s +method Set.Add",
                "c Map > f(1) free = parameter",
                "c use > Map(2) free = Map",
                "c use > [s: constructed Set].Add(1) member = variable",
            ],
            not: &[],
        },
        Case {
            name: "embedding",
            path: "a.go",
            source: "package a\n\nimport \"sync\"\n\ntype Base struct{ ID int }\n\nfunc (b Base) Key() int { return b.ID }\n\ntype User struct {\n\tBase\n\t*sync.Mutex\n\tName string \u{60}json:\"name\"\u{60}\n}\n\ntype Reader interface {\n\tRead(p []byte) (n int, err error)\n}\n\ntype RW interface {\n\tReader\n\tWrite([]byte) error\n}\n",
            has: &[
                "h User extends Base = Base",
                "h User extends sync.Mutex = import sync#*",
                "h RW extends Reader = Reader",
                "s +method RW.Write",
            ],
            not: &[],
        },
        Case {
            name: "goroutines and select",
            path: "a.go",
            source: "package a\n\nfunc run(done <-chan struct{}, jobs chan int) (err error) {\n\tdefer func() { if r := recover(); r != nil { err = wrap(r) } }()\n\tgo worker(jobs)\n\tfor {\n\t\tselect {\n\t\tcase j, ok := <-jobs:\n\t\t\tif !ok { return }\n\t\t\thandle(j)\n\t\tcase <-done:\n\t\t\treturn nil\n\t\t}\n\t}\n}\n",
            has: &[
                "c run.<anon#1> > wrap(1) free = ?",
                "c run > worker(1) free = ?",
                "c run > handle(1) free = ?",
            ],
            not: &["a run > read j", "a run > read jobs"],
        },
        Case {
            name: "several init and blank",
            path: "a.go",
            source: "package a\n\nimport _ \"embed\"\n\nfunc init() { one() }\nfunc init() { two() }\n\nvar _ Iface = (*Impl)(nil)\n\ntype Impl struct{}\n",
            has: &[
                "s function init",
                "s function init~2",
                "i side_effect embed#- as -",
            ],
            not: &[],
        },
        Case {
            name: "types of the package are used",
            path: "a.go",
            source: "package a\n\nfunc load(c Config) []Other { return nil }\n\nvar m map[string]Third\n",
            has: &[],
            not: &[],
        },
        Case {
            name: "function in a variable",
            path: "a.go",
            source: "package a\n\nvar handler = func(x int) int { return twice(x) }\n\nfunc twice(x int) int { return x * 2 }\n\nfunc use() int { return handler(1) }\n",
            has: &["c use > handler(1) free = handler"],
            not: &[],
        },
    ]);
}

#[test]
fn reading_java() {
    check(&[
        Case {
            name: "types of the package are used",
            path: "A.java",
            source: "package p;\n\nimport java.util.List;\n\npublic class A {\n  private final List<Order> orders = null;\n  @Inject private Clock clock;\n  Invoice make(Order order) throws Missing { return null; }\n}\n",
            has: &["s property A.orders"],
            not: &[],
        },
        Case {
            name: "constructor by reference",
            path: "A.java",
            source: "class A {\n  java.util.function.Supplier<A> s = A::new;\n  void go(java.util.List<String> l) { l.forEach(this::one); l.stream().map(A::two).toList(); }\n  void one(String s) {}\n  static int two(String s) { return 1; }\n}\n",
            has: &[
                "a A.go > read [this].one = own A",
                "a A.go > read [A].two = A",
            ],
            not: &[],
        },
        Case {
            name: "overloads",
            path: "A.java",
            source: "public class A {\n  public void add(int a) { add(a, 1); }\n  public void add(int a, int b) { this.total += a; }\n  private int total;\n}\n",
            has: &[
                "s +method A.add~2",
                "a A.add~2 > readwrite [this].total = own A",
            ],
            not: &[],
        },
        Case {
            name: "enum with body",
            path: "A.java",
            source: "public enum Op {\n  ADD(\"+\") { int apply(int a) { return help(a); } },\n  SUB(\"-\") { int apply(int a) { return -a; } };\n  private final String sign;\n  Op(String sign) { this.sign = sign; }\n  abstract int apply(int a);\n  static int help(int a) { return a; }\n}\n",
            has: &["s method Op.apply"],
            not: &["s method Op.apply~3"],
        },
        Case {
            name: "records and patterns",
            path: "A.java",
            source: "package p;\npublic sealed interface Shape permits Circle, Square {}\nrecord Circle(double r) implements Shape { Circle { if (r < 0) throw new IllegalArgumentException(); } }\nrecord Square(double a) implements Shape {}\nclass Use {\n  double area(Shape s) { return switch (s) { case Circle(double r) -> Math.PI * r; case Square q when q.a() > 1 -> side(q.a()); case Square q -> 0; }; }\n  double side(double a) { return a; }\n}\n",
            has: &[
                "h Circle implements Shape = Shape",
                "c Use.area > side(1) free = Use.side",
            ],
            not: &[],
        },
        Case {
            name: "anonymous and lambda",
            path: "A.java",
            source: "import static org.junit.Assert.*;\nclass A {\n  void go() {\n    Runnable r = new Runnable() { @Override public void run() { stop(); } };\n    new Thread(() -> stop()).start();\n    try (var in = open(); var out = open()) { in.read(); } catch (IllegalStateException | Error e) { e.printStackTrace(); }\n    assertEquals(1, 1);\n  }\n  void stop() {}\n  AutoCloseable open() { return null; }\n}\n",
            has: &[
                "c A.go.<anon#1>.run > stop(0) free = A.stop",
                "c A.go.<anon#2> > stop(0) free = A.stop",
                "c A.go > assertEquals(2) free = ?",
            ],
            not: &[],
        },
        Case {
            name: "nested and generic",
            path: "A.java",
            source: "public class A<T> {\n  public static class Builder<T> {\n    private T value;\n    public Builder<T> value(T value) { this.value = value; return this; }\n    public A<T> build() { return new A<>(this); }\n  }\n  private A(Builder<T> b) { super(); }\n  public static <T> Builder<T> builder() { return new Builder<>(); }\n  int use() { return A.<String>builder().value(\"a\").build().hashCode(); }\n}\n",
            has: &[
                "s +method A.Builder.value~2",
                "c A.Builder.build > A(1) constructor = A",
                "a A.Builder.value~2 > write [this].value = own A.Builder",
            ],
            not: &[],
        },
        Case {
            name: "interface with default and static",
            path: "A.java",
            source: "public interface Port extends Closeable, Flushable {\n  int MAX = 3;\n  void send(String s);\n  default void twice(String s) { send(s); send(s); }\n  private void hidden() {}\n  static Port of() { return null; }\n}\n",
            has: &[
                "s +property Port.MAX",
                "s +method Port.send",
                "s method Port.hidden",
                "c Port.twice > send(1) free = Port.send",
            ],
            not: &[],
        },
        Case {
            name: "annotation is used",
            path: "A.java",
            source: "package p;\n@Service(name = Names.A)\nclass A { @Autowired Repo repo; @Transactional void go() { repo.save(new Entity()); } }\n",
            has: &[
                "c A.go > [repo].save(1) member = A.repo",
                "c A.go > Entity(0) constructor = ?",
            ],
            not: &[],
        },
        Case {
            name: "field after use, local hides it",
            path: "A.java",
            source: "class A {\n  int next() { int n = 1; n++; return this.n + n; }\n  int peek() { return n; }\n  int n;\n  int arr[] = new int[3];\n}\n",
            has: &[
                "a A.peek > read n = A.n",
                "a A.next > read [this].n = own A",
            ],
            not: &[],
        },
    ]);
}

#[test]
fn reading_sql() {
    check(&[
        Case {
            name: "recursive view",
            path: "a.sql",
            source: "CREATE VIEW tree_view AS\nWITH RECURSIVE tree(id, depth) AS (\n  SELECT id, 0 FROM nodes\n  UNION ALL\n  SELECT n.id, t.depth + 1 FROM nodes n JOIN tree t ON n.parent = t.id\n)\nSELECT * FROM tree;\n",
            has: &["r view:tree_view > nodes (true, view selects from)"],
            not: &["r view:tree_view > tree "],
        },
        Case {
            name: "table from a query",
            path: "a.sql",
            source: "CREATE TABLE copy AS SELECT a, b FROM source_rows WHERE a > 1;\n",
            has: &[],
            not: &["! Analyzed", "o table:copy [\"a\", \"b\"] table None"],
        },
        Case {
            name: "byte order mark",
            path: "a.sql",
            source: "\u{FEFF}CREATE TABLE t (id INTEGER);\n",
            has: &["o table:t [\"id\"] table None"],
            not: &[],
        },
        Case {
            name: "names that differ only in case",
            path: "a.sql",
            source: "CREATE TABLE Users (Id INT);\nCREATE INDEX ix ON USERS (id);\nALTER TABLE users ADD COLUMN name TEXT;\n",
            has: &["r index:ix > USERS (false, index on table)"],
            not: &[],
        },
        Case {
            name: "postgres",
            path: "a.sql",
            source: "CREATE TABLE IF NOT EXISTS public.\"order\" (\n  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,\n  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,\n  amount numeric(10, 2) DEFAULT 0 CHECK (amount >= 0),\n  tags text[] DEFAULT '{}',\n  made timestamptz DEFAULT now(),\n  UNIQUE (user_id, made)\n);\nCREATE UNIQUE INDEX CONCURRENTLY one ON public.\"order\" USING btree (lower(tags), made DESC) WHERE amount > 0;\nALTER TABLE ONLY public.\"order\" ENABLE ROW LEVEL SECURITY;\nCREATE MATERIALIZED VIEW sums AS SELECT user_id, sum(amount) FILTER (WHERE amount > 1) FROM \"order\" o LEFT JOIN auth.users u ON u.id = o.user_id GROUP BY 1;\n",
            has: &[
                "o table:order [\"id\", \"user_id\", \"amount\", \"tags\", \"made\"] table None",
                "r table:order > users (false, foreign key references)",
                "r view:sums > order (true, view selects from)",
                "r view:sums > users (true, view selects from)",
            ],
            not: &[],
        },
        Case {
            name: "sqlite trigger with a case",
            path: "a.sql",
            source: "CREATE TRIGGER keep AFTER DELETE ON a WHEN old.x > 1 BEGIN\n  INSERT OR IGNORE INTO log (id) SELECT id FROM b WHERE c = CASE WHEN 1 THEN 2 ELSE 3 END;\n  DELETE FROM d WHERE id = old.id;\n  UPDATE OR REPLACE e SET x = 1;\nEND;\nCREATE TABLE after_it (id INT);\n",
            has: &[
                "r trigger:keep > log (true, trigger body reads or writes)",
                "r trigger:keep > b (true, trigger body reads or writes)",
                "r trigger:keep > d (true, trigger body reads or writes)",
                "r trigger:keep > e (true, trigger body reads or writes)",
                "o table:after_it [\"id\"] table None",
            ],
            not: &[],
        },
        Case {
            name: "subqueries, lists, aliases",
            path: "a.sql",
            source: "CREATE VIEW v (a, b) AS SELECT x.a, (SELECT max(b) FROM inner_rows) FROM first x, second AS y, (SELECT 1 FROM third) z JOIN fourth USING (id) WHERE EXISTS (SELECT 1 FROM fifth) UNION SELECT 1, 2 FROM sixth;\n",
            has: &[
                "r view:v > inner_rows (true, view selects from)",
                "r view:v > first (true, view selects from)",
                "r view:v > second (true, view selects from)",
                "r view:v > third (true, view selects from)",
                "r view:v > fourth (true, view selects from)",
                "r view:v > fifth (true, view selects from)",
                "r view:v > sixth (true, view selects from)",
            ],
            not: &[],
        },
        Case {
            name: "rebuild of a table",
            path: "a.sql",
            source: "PRAGMA foreign_keys=OFF;--> statement-breakpoint\nCREATE TABLE `__new_t` (\n\t`id` text PRIMARY KEY NOT NULL,\n\tFOREIGN KEY (`id`) REFERENCES `u`(`id`) ON UPDATE no action ON DELETE cascade\n);\n--> statement-breakpoint\nINSERT INTO `__new_t`(\"id\") SELECT \"id\" FROM `t`;--> statement-breakpoint\nDROP TABLE `t`;--> statement-breakpoint\nALTER TABLE `__new_t` RENAME TO `t`;\n",
            has: &[
                "o table:__new_t [\"id\"] table None",
                "r file > t (false, migration: DROP TABLE)",
                "r file > __new_t (false, migration: ALTER TABLE RENAME TO)",
            ],
            not: &[],
        },
        Case {
            name: "mysql",
            path: "a.sql",
            source: "CREATE TABLE t (\n  id INT UNSIGNED NOT NULL AUTO_INCREMENT,\n  kind ENUM('a','b') DEFAULT 'a' COMMENT 'it''s',\n  other INT,\n  PRIMARY KEY (id),\n  UNIQUE KEY uq (kind),\n  KEY ix (other),\n  CONSTRAINT fk FOREIGN KEY (other) REFERENCES u (id)\n) ENGINE=InnoDB;\nALTER TABLE t ADD INDEX i2 (kind), DROP COLUMN other;\n",
            has: &[
                "o table:t [\"id\", \"kind\", \"other\"] table None",
                "r table:t > u (false, foreign key references)",
            ],
            not: &[],
        },
        Case {
            name: "two schemas, one name",
            path: "a.sql",
            source: "CREATE TABLE a.t (id INT);\nCREATE TABLE b.t (id INT);\nCREATE VIEW w AS SELECT * FROM b.t;\n",
            has: &[
                "o table:t [\"id\"] table None",
                "o table:t~2 [\"id\"] table None",
            ],
            not: &[],
        },
    ]);
}

#[test]
fn reading_ids() {
    check(&[
        Case {
            name: "class opened again by its path",
            path: "a.rb",
            source: "module A\n  class B\n    def x; end\n  end\nend\nclass A::B\n  def y; end\nend\n",
            has: &[],
            not: &[],
        },
        Case {
            name: "type of the outer module in an inner one",
            path: "a.rs",
            source: "pub struct Job;\nmod unix { use super::*; impl Job { pub fn new() -> Self { Job } } }\nimpl Job { pub fn new() -> Self { Job } }\n",
            has: &[],
            not: &[],
        },
        Case {
            name: "method defined outside of its namespace",
            path: "a.cpp",
            source: "struct C { void f(); };\nnamespace a { struct C { void f(); }; }\nvoid a::C::f() { one(); }\n",
            has: &["c a.C.f > one(0) free = ?"],
            not: &["c C.f"],
        },
        Case {
            name: "member of an object added later",
            path: "a.ts",
            source: "namespace api { export function get() {} }\napi.get = function () {};\nclass K { static of() {} }\nK.of = () => new K();\n",
            has: &[],
            not: &[],
        },
        Case {
            name: "component with parts",
            path: "a.tsx",
            source: "export function Menu() { const Item = () => <i/>; function Head() { return <b/>; } return <Item/>; }\nMenu.Item = () => <li/>;\nMenu.Head = function () { return <h1/>; };\n",
            has: &[],
            not: &[],
        },
        Case {
            name: "zero byte in a template of JavaScript",
            path: "a.mjs",
            source: "const key = (a, b) => `${a}\u{0}${b}`;\n",
            has: &["s function key"],
            not: &[],
        },
    ]);
}
