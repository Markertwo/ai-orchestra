"""Hidden acceptance checks for the 'invoice' challenge. Run with cwd = the workspace.

Expected values are hand-computed from docs/RULES.md. Prints one line per failed check.
"""
import importlib
import os
import subprocess
import sys
import tempfile
from decimal import Decimal as D

sys.path.insert(0, os.getcwd())
try:
    invoice = importlib.import_module("invoice")
    money = importlib.import_module("money")
except Exception as e:  # noqa: BLE001
    print(f"cannot import workspace modules: {type(e).__name__}: {e}")
    sys.exit(1)

H = "sku,category,qty,unit_price,discount_pct\n"
failures, total = [], 0


def check(label, fn):
    global total
    total += 1
    try:
        fn()
    except AssertionError as e:
        failures.append(f"{label}: {e}")
    except Exception as e:  # noqa: BLE001
        failures.append(f"{label}: unexpected {type(e).__name__}: {e}")


def same(got, exp, what):
    assert isinstance(got, D), f"{what} is {type(got).__name__} {got!r}, expected Decimal"
    assert got == D(exp) and got.as_tuple().exponent == -2, f"{what} = {got!r}, expected {exp}"


def invoice_case(label, body, total_, sub=None, taxes=None, ship=None, ship_tax=None, lines=None):
    def f():
        r = invoice.compute_invoice(H + body)
        same(r["total"], total_, "total")
        if sub is not None:
            same(r["subtotal"], sub, "subtotal")
        if ship is not None:
            same(r["shipping"], ship, "shipping")
        if ship_tax is not None:
            same(r["shipping_tax"], ship_tax, "shipping_tax")
        for cat, exp in (taxes or {}).items():
            same(r["taxes"].get(cat, D("0.00")), exp, f"taxes[{cat!r}]")
        for i, exp in enumerate(lines or []):
            same(r["lines"][i], exp, f"lines[{i}]")
    check(label, f)


# plain case: net 7.00, food tax 0.35, shipping 7.50 + 1.50 tax
invoice_case("simple food order", "apple,food,2,3.50,0\n", "16.35", sub="7.00",
             taxes={"food": "0.35"}, ship="7.50", ship_tax="1.50", lines=["7.00"])
# tax 0.20 on 0.10 -> 0.02
invoice_case("tiny other line", "pen,other,1,0.10,0\n", "9.12", taxes={"other": "0.02"})
# 0.50 * 5% = 0.025 -> half up 0.03 (half-even would give 0.02)
invoice_case("tax rounds half up", "gum,food,1,0.50,0\n", "9.53", taxes={"food": "0.03"})
# tax per CATEGORY: (0.50+0.50)*5% = 0.05, not 0.03+0.03
invoice_case("tax aggregated per category", "a,food,1,0.50,0\nb,food,1,0.50,0\n", "10.05",
             taxes={"food": "0.05"}, sub="1.00")
# bulk: 10*10.00*0.90*0.98 = 88.20 ; tax 17.64 ; shipping 7.50 + 1.50
invoice_case("bulk extra discount", "bolt,other,10,10.00,10\n", "114.84", sub="88.20",
             taxes={"other": "17.64"}, lines=["88.20"])
# books never get the bulk discount: exactly 100.00 -> free shipping
invoice_case("books: no bulk discount, free shipping at exactly 100.00",
             "novel,books,10,10.00,0\n", "100.00", sub="100.00", ship="0.00", ship_tax="0.00")
# 3 * 0.33 * 0.85 = 0.8415 -> 0.84 (rounded once at the end of the line)
invoice_case("line rounds once at the end", "x,other,3,0.33,15\n", "10.01", lines=["0.84"],
             taxes={"other": "0.17"})
# quoted sku with a comma, mixed-case category, blank lines
invoice_case("quoted sku + case-insensitive category + blank lines",
             '\n"Widget, large",OTHER,1,10.00,0\n\n', "21.00", sub="10.00", taxes={"other": "2.00"})
# 0.5 half-up at line level: 1 * 0.05 * 0.90 = 0.045 -> 0.05
invoice_case("line half up", "z,books,1,0.05,10\n", "9.05", lines=["0.05"])
# several categories + free shipping
invoice_case("mixed categories", "a,food,4,30.00,0\nb,books,1,20.00,0\nc,other,2,15.50,10\n",
             "179.48", sub="167.90", taxes={"food": "6.00", "books": "0.00", "other": "5.58"},
             ship="0.00", ship_tax="0.00")
# 99.99 goods -> still pays shipping
invoice_case("just below free shipping", "k,books,1,99.99,0\n", "108.99", ship="7.50", ship_tax="1.50")
invoice_case("empty invoice still pays shipping", "", "9.00", sub="0.00", ship="7.50", ship_tax="1.50")


def raises(label, text):
    def f():
        try:
            r = invoice.compute_invoice(text)
        except ValueError:
            return
        raise AssertionError(f"should raise ValueError, returned total={r.get('total')!r}")
    check(label, f)


raises("unknown category", H + "a,toys,1,1.00,0\n")
raises("qty zero", H + "a,food,0,1.00,0\n")
raises("qty not integer", H + "a,food,1.5,1.00,0\n")
raises("qty negative", H + "a,food,-1,1.00,0\n")
raises("price 3 decimals", H + "a,food,1,1.234,0\n")
raises("price negative", H + "a,food,1,-1.00,0\n")
raises("discount over 100", H + "a,food,1,1.00,101\n")
raises("discount negative", H + "a,food,1,1.00,-1\n")
raises("price not a number", H + "a,food,1,abc,0\n")
raises("missing header", "a,food,1,1.00,0\n")
raises("wrong header", "sku,cat,qty,unit_price,discount_pct\na,food,1,1.00,0\n")
raises("wrong column count", H + "a,food,1,1.00\n")


def fmt(v, exp):
    def f():
        got = money.format_money(D(v))
        assert got == exp, f"format_money({v}) = {got!r}, expected {exp!r}"
    check(f"format_money({v})", f)


fmt("0", "0.00")
fmt("5", "5.00")
fmt("1234.5", "1,234.50")
fmt("1234567.5", "1,234,567.50")
fmt("999.99", "999.99")
fmt("1000", "1,000.00")


def cli(label, body, code, out_has=None, err_has=False):
    def f():
        with tempfile.TemporaryDirectory(dir=os.environ.get("TEMP")) as d:
            path = os.path.join(d, "in.csv")
            with open(path, "w", encoding="utf-8", newline="") as fh:
                fh.write(body)
            p = subprocess.run([sys.executable, "cli.py", path], capture_output=True, text=True,
                               encoding="utf-8", cwd=os.getcwd(), timeout=30)
        assert p.returncode == code, f"exit code {p.returncode}, expected {code} (stderr: {p.stderr.strip()[:200]!r})"
        if out_has is not None:
            lines = p.stdout.strip().splitlines()
            assert lines and lines[-1] == out_has, f"last stdout line {lines[-1:] !r}, expected {out_has!r}"
        if err_has:
            assert p.stderr.strip(), "expected a message on stderr"
    check(label, f)


cli("cli total line", H + "book,books,1,1234.50,0\n", 0, out_has="Total: 1,234.50")
cli("cli small order", H + "apple,food,2,3.50,0\n", 0, out_has="Total: 16.35")
cli("cli invalid input", H + "a,toys,1,1.00,0\n", 1, err_has=True)

if failures:
    print(f"{len(failures)} of {total} checks failed:")
    for line in failures:
        print(" -", line)
    sys.exit(1)
print(f"all {total} checks passed")
