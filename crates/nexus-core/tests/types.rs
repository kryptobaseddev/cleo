//! Uses of types and decorators, in every language that is read in full.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

/// Checks uses that must be there, and that no type parameter is one.
fn check(path: &str, source: &str, expected: &[&str]) {
    let file = read(path, source);
    assert_eq!(word(&file.status), "analyzed", "{path}: {:?}", file.reason);
    let uses = types(facts(&file));
    assert_has(&uses, expected);
    assert!(!uses.iter().any(|line| line.contains(" T =")), "{uses:#?}");
}

#[test]
fn typescript_uses_types() {
    let source = "import { Order, type Shape } from './api';
import * as space from './space';
interface Box<T extends Shape> extends space.Base<Order> { all: Order[]; one(by: T): Promise<Order>; }
type Key<T> = Order | T extends infer U ? U : never;
@Mark
class Shop { @Inject() items: Map<string, space.Item> = new Map<string, Order>(); }
function run<T>(x: Order, call: <U>(y: U) => T) { return x as Shape; }
";
    check(
        "a.ts",
        source,
        &[
            "Box > bound Shape = import ./api#Shape",
            "Box > argument Order = import ./api#Order",
            "Box.all > element Order = import ./api#Order",
            "Box.one > annotation Promise = ?",
            "Box.one > argument Order = import ./api#Order",
            "Key > annotation Order = import ./api#Order",
            "Shop > decorator Mark = ?",
            "Shop.items > decorator Inject = ?",
            "Shop.items > argument space.Item = import ./space#*",
            "Shop.items > argument Order = import ./api#Order",
            "run > annotation Order = import ./api#Order",
            "run > annotation Shape = import ./api#Shape",
        ],
    );
    let uses = types(facts(&read("a.ts", source)));
    assert!(!uses.iter().any(|line| line.contains(" U =")), "{uses:#?}");
    // A parent is a parent, and not a use as well.
    assert!(
        !uses.iter().any(|line| line.contains("space.Base")),
        "{uses:#?}"
    );
}

#[test]
fn python_uses_types() {
    check(
        "a.py",
        "from api import Order
import space

class Box[T: Order](Base[Order]):
    all: list[Order] = []
    one: \"space.Item | None\" = None

    def get(self, key: Order, other: dict[str, 'Order'], last: T) -> space.Item:
        return key

@mark
@space.route('/')
def run(x: Literal['Nothing']):
    pass
",
        &[
            "Box > bound Order = import api#Order",
            "Box > argument Order = import api#Order",
            "Box.all > argument Order = import api#Order",
            "Box.one > annotation space.Item = import space#*",
            "Box.get > annotation Order = import api#Order",
            "Box.get > argument Order = import api#Order",
            "Box.get > annotation space.Item = import space#*",
            "run > decorator mark = ?",
            "run > decorator space.route = import space#*",
        ],
    );
}

#[test]
fn go_uses_types() {
    check(
        "a.go",
        "package a

import \"a/space\"

type Box[T Shape] struct {
	all []Order
	by  map[string]*Order
	one T
}

func (b *Box[T]) Get(key Order, last T) (space.Item, error) {
	return Pair[int, Order]{}, nil
}
",
        &[
            "Box > bound Shape = ?",
            "Box.all > element Order = ?",
            "Box.by > element Order = ?",
            "Box.Get > annotation Order = ?",
            "Box.Get > annotation space.Item = import a/space#*",
            "Box.Get > argument Order = ?",
        ],
    );
}

#[test]
fn rust_uses_types() {
    check(
        "a.rs",
        "#[derive(Debug, Serialize)]
pub struct Case<T: Shape> { all: Vec<Order>, one: [Order; 2], kind: T }
#[route(get)]
fn run<T>(x: &space::Item, y: T) -> Option<Order> where Order: Sized { Vec::<Order>::new() }
impl Show for Order { type Out = Other; }
",
        &[
            "Case > decorator Serialize = ?",
            "Case > bound Shape = ?",
            "Case.all > argument Order = ?",
            "Case.one > element Order = ?",
            "run > decorator route = ?",
            "run > annotation space::Item = ?",
            "run > argument Order = ?",
            "run > bound Sized = ?",
            "Order.Out > annotation Other = ?",
        ],
    );
}

#[test]
fn java_uses_types() {
    check(
        "Box.java",
        "@Service class Box<T extends Shape> extends Base<Order> {
  @Inject List<Order> all;
  Order[] many;
  T one;
  space.Item get(Order key) throws Missing { return (Item) null; }
}
",
        &[
            "Box > decorator Service = ?",
            "Box > bound Shape = ?",
            "Box > argument Order = ?",
            "Box.all > decorator Inject = ?",
            "Box.all > annotation List = ?",
            "Box.all > argument Order = ?",
            "Box.many > element Order = ?",
            "Box.get > annotation space.Item = ?",
            "Box.get > annotation Order = ?",
            "Box.get > annotation Missing = ?",
            "Box.get > annotation Item = ?",
        ],
    );
}

#[test]
fn a_file_says_what_is_not_read() {
    for (path, source, gap) in [
        ("a.ts", "", "types in comments"),
        ("a.py", "", "types in comments"),
        ("a.go", "", "guessed"),
        ("a.rs", "", "types inside of macros"),
        ("A.java", "", "types in comments"),
        ("a.c", "", "types are not read"),
        ("a.cpp", "", "types are not read"),
        ("a.rb", "", "types are not read"),
        ("a.sql", "", "table that is made from a query"),
    ] {
        let told = read(path, source).capabilities.limitations.join("; ");
        assert!(told.contains(gap), "{path}: {told}");
    }
}
