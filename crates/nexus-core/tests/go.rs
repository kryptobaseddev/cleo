//! Go: symbols, names and references.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

const SHOP: &str = r#"// Package shop sells things.
package shop

import (
	"fmt"
	. "math"
	_ "embed"
	db "example.org/store/v2"
	"gopkg.in/yaml.v3"
)

// Limit is the most that is sold at once.
const Limit, low = 10, 1

var current = New()

type (
	// ID names an item.
	ID = string
	// State says how far it is.
	State int
)

// Shop sells.
type Shop struct {
	Base
	*db.Conn
	// Name is shown.
	Name, title string
	items map[ID]*Item
	hook func(a int) error
}

// Seller is what sells.
type Seller interface {
	fmt.Stringer
	// Sell sells one.
	Sell(item *Item, count int) (bool, error)
	~int | string
}

// New makes a shop.
func New(names ...string) *Shop {
	return &Shop{Name: names[0], title: "x"}
}

// Sell sells.
func (s *Shop) Sell(item *Item, count int) (ok bool, err error) {
	s.title = item.Name
	s.count++
	total := item.Price(count)
	total = total + Limit
	if shop, err := find(s); err == nil {
		shop.Close()
	}
	made := Item{}
	made.Check(names...)
	fmt.Println(func() int { return low }())
	s.items[item.ID].Done()
	return Sell[int](total), nil
}

func (Other) hidden() {}

func (b *Box[K, V]) Open() { b.close() }
"#;

#[test]
fn go_gives_symbols() {
    let file = read("shop.go", SHOP);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+constant Limit",
            "constant low",
            "variable current",
            "+type_alias ID",
            "+type_alias State",
            "+struct Shop",
            "+property Shop.Name",
            "property Shop.title",
            "property Shop.items",
            "property Shop.hook",
            "+interface Seller",
            "+method Seller.Sell",
            "+function New",
            "+method Shop.Sell",
            "function Shop.Sell.<anon#1>",
            "method Other.hidden",
            "+method Box.Open",
        ]
    );
    let doc = |name| symbol(facts, name).doc.map(|doc| facts.name(doc));
    assert_eq!(
        doc("Limit"),
        Some("Limit is the most that is sold at once.")
    );
    assert_eq!(doc("State"), Some("State says how far it is."));
    assert_eq!(doc("Shop.Name"), Some("Name is shown."));
    assert_eq!(doc("Seller.Sell"), Some("Sell sells one."));
    assert_eq!(facts.package.map(|name| facts.name(name)), Some("shop"));
    let sell = symbol(facts, "Shop.Sell");
    assert_eq!(sell.params.len(), 2);
    assert_eq!(
        sell.return_type.map(|text| facts.name(text)),
        Some("(ok bool, err error)")
    );
}

#[test]
fn go_lists_imports_and_parents() {
    let file = read("shop.go", SHOP);
    let facts = facts(&file);
    assert_eq!(
        imports(facts),
        [
            "named fmt#* as fmt",
            "wildcard math#* as -",
            "side_effect embed#- as -",
            "named example.org/store/v2#* as db",
            "named gopkg.in/yaml.v3#* as yaml",
        ]
    );
    assert_eq!(
        parents(facts),
        [
            "Shop extends Base = ?",
            "Shop extends db.Conn = import example.org/store/v2#*",
            "Seller extends fmt.Stringer = import fmt#*",
        ]
    );
}

#[test]
fn go_binds_calls_and_accesses() {
    let file = read("shop.go", SHOP);
    let facts = facts(&file);
    assert_has(
        &calls(facts),
        &[
            "file > New(0) free = New",
            "New > Shop(..) constructor = Shop",
            "Shop.Sell > [item: written Item].Price(1) member = parameter",
            "Shop.Sell > find(1) free = ?",
            "Shop.Sell > [shop: returned find].Close(0) member = variable",
            "Shop.Sell > [made: constructed Item].Check(..) member = variable",
            "Shop.Sell > [fmt].Println(1) member = import fmt#*",
            "Shop.Sell > [()].Done(0) member = expression",
            "Shop.Sell > Sell(1) free = ?",
            "Box.Open > [b: written Box].close(0) member = parameter",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "Shop.Sell > write [s: written Shop].title = parameter",
            "Shop.Sell > readwrite [s: written Shop].count = parameter",
            "Shop.Sell > read [item: written Item].Name = parameter",
            "Shop.Sell > read Limit = Limit",
            "Shop.Sell.<anon#1> > read low = low",
        ],
    );
}

#[test]
fn a_new_name_counts_only_behind_its_declaration() {
    let source = "package a\nfunc run(x *Old) {\n\tx.first()\n\tif x := x.next(); x != nil {\n\t\tx.second()\n\t}\n}\n";
    let file = read("a.go", source);
    assert_has(
        &calls(facts(&file)),
        &[
            "run > [x: written Old].next(0) member = parameter",
            "run > [x: returned x.next].second(0) member = variable",
        ],
    );
}

#[test]
fn the_shared_fixture_gives_no_less_than_before() {
    let file = read("sample.go", &shared_fixture("go/sample.go"));
    let floor = [
        ("type_alias", 1),
        ("interface", 2),
        ("struct", 5),
        ("property", 9),
        ("method", 12),
        ("function", 5),
    ];
    assert_floor(facts(&file), &floor, 5, 2);
}
