// Tiny spreadsheet solver: evaluates every formula cell of every
// workbook under make.fun's formula subset (SPEC v1) and writes
// values.txt per instance. Node 22, standard library only.
// Local run: MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

// ---------- values ----------
type Val =
  | { t: "blank" }
  | { t: "n"; v: number }
  | { t: "s"; v: string }
  | { t: "b"; v: boolean }
  | { t: "e"; v: string };

const BLANK: Val = { t: "blank" };
const num = (v: number): Val => ({ t: "n", v: v === 0 ? 0 : v });
const err = (v: string): Val => ({ t: "e", v });
const isErr = (v: Val): v is { t: "e"; v: string } => v.t === "e";

const E_DIV = "#DIV/0!";
const E_VAL = "#VALUE!";
const E_REF = "#REF!";
const E_NAME = "#NAME?";
const E_NA = "#N/A";
const E_NUM = "#NUM!";
const E_CIRC = "#CIRC!";

// ---------- coercion ----------
const NUM_TEXT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?%?$/;

function toNumber(v: Val): Val {
  switch (v.t) {
    case "n": return v;
    case "b": return num(v.v ? 1 : 0);
    case "blank": return num(0);
    case "e": return v;
    case "s": {
      const s = v.v.trim();
      if (!NUM_TEXT_RE.test(s)) return err(E_VAL);
      const pct = s.endsWith("%");
      const n = Number(pct ? s.slice(0, -1) : s);
      if (!Number.isFinite(n)) return err(E_VAL);
      return num(pct ? n / 100 : n);
    }
  }
}

function toText(v: Val): Val {
  switch (v.t) {
    case "s": return v;
    case "blank": return { t: "s", v: "" };
    case "b": return { t: "s", v: v.v ? "TRUE" : "FALSE" };
    case "e": return v;
    case "n": return { t: "s", v: v.v === 0 ? "0" : String(Number(v.v.toPrecision(15))) };
  }
}

function toBool(v: Val): Val {
  switch (v.t) {
    case "b": return v;
    case "n": return { t: "b", v: v.v !== 0 };
    case "blank": return { t: "b", v: false };
    case "e": return v;
    case "s": {
      const s = v.v.toLowerCase();
      if (s === "true") return { t: "b", v: true };
      if (s === "false") return { t: "b", v: false };
      return err(E_VAL);
    }
  }
}

function toInt(v: Val): Val {
  const n = toNumber(v);
  if (isErr(n)) return n;
  return num(Math.trunc((n as { v: number }).v));
}

// ---------- references ----------
function colOf(ref: string): number {
  return ref.charCodeAt(0) - 65;
}
function rowOf(ref: string): number {
  return Number(ref.slice(1));
}
function refName(col: number, row: number): string {
  return String.fromCharCode(65 + col) + row;
}

interface RangeRect { c1: number; r1: number; c2: number; r2: number }

function rectOf(a: string, b: string): RangeRect {
  return {
    c1: Math.min(colOf(a), colOf(b)),
    r1: Math.min(rowOf(a), rowOf(b)),
    c2: Math.max(colOf(a), colOf(b)),
    r2: Math.max(rowOf(a), rowOf(b)),
  };
}

function rectCells(rect: RangeRect): string[] {
  const out: string[] = [];
  for (let r = rect.r1; r <= rect.r2; r++) {
    for (let c = rect.c1; c <= rect.c2; c++) out.push(refName(c, r));
  }
  return out;
}

// ---------- tokenizer ----------
type Tok =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "ref"; v: string }
  | { k: "word"; v: string }
  | { k: "op"; v: string }
  | { k: "lp" } | { k: "rp" } | { k: "comma" } | { k: "colon" } | { k: "pct" };

const REF_RE = /^\$?[A-Z]\$?[1-9]\d{0,2}$/;

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t") { i++; continue; }
    if (ch === '"') {
      let s = "";
      i++;
      while (i < src.length) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') { s += '"'; i += 2; }
          else { i++; break; }
        } else { s += src[i]; i++; }
      }
      toks.push({ k: "str", v: s });
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      toks.push({ k: "num", v: Number(src.slice(i, j)) });
      i = j;
      continue;
    }
    if (ch === "(") { toks.push({ k: "lp" }); i++; continue; }
    if (ch === ")") { toks.push({ k: "rp" }); i++; continue; }
    if (ch === ",") { toks.push({ k: "comma" }); i++; continue; }
    if (ch === ":") { toks.push({ k: "colon" }); i++; continue; }
    if (ch === "%") { toks.push({ k: "pct" }); i++; continue; }
    if (ch === "<" && src[i + 1] === ">") { toks.push({ k: "op", v: "<>" }); i += 2; continue; }
    if ((ch === "<" || ch === ">") && src[i + 1] === "=") { toks.push({ k: "op", v: ch + "=" }); i += 2; continue; }
    if ("=<>+-*/^&".includes(ch)) { toks.push({ k: "op", v: ch }); i++; continue; }
    // word / reference / function name
    let j = i;
    while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
    const w = src.slice(i, j);
    if (REF_RE.test(w.toUpperCase())) toks.push({ k: "ref", v: w.replace(/\$/g, "").toUpperCase() });
    else toks.push({ k: "word", v: w });
    i = j;
  }
  return toks;
}

// ---------- AST ----------
type Node =
  | { k: "lit"; v: Val }
  | { k: "ref"; ref: string }
  | { k: "range"; rect: RangeRect }
  | { k: "name" }
  | { k: "un"; op: string; a: Node }
  | { k: "pct"; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "call"; name: string; args: Node[] };

class Parser {
  private pos = 0;
  private toks: Tok[];
  constructor(toks: Tok[]) { this.toks = toks; }
  private peek(): Tok | undefined { return this.toks[this.pos]; }
  private next(): Tok | undefined { return this.toks[this.pos++]; }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t !== undefined && t.k === "op" && t.v === v;
  }

  parse(): Node { return this.comparison(); }

  private comparison(): Node {
    let a = this.concat();
    while (true) {
      const t = this.peek();
      if (t && t.k === "op" && ["=", "<>", "<", ">", "<=", ">="].includes(t.v)) {
        this.next();
        a = { k: "bin", op: t.v, a, b: this.concat() };
      } else return a;
    }
  }

  private concat(): Node {
    let a = this.additive();
    while (this.isOp("&")) { this.next(); a = { k: "bin", op: "&", a, b: this.additive() }; }
    return a;
  }

  private additive(): Node {
    let a = this.multiplicative();
    while (this.isOp("+") || this.isOp("-")) {
      const op = (this.next() as { v: string }).v;
      a = { k: "bin", op, a, b: this.multiplicative() };
    }
    return a;
  }

  private multiplicative(): Node {
    let a = this.power();
    while (this.isOp("*") || this.isOp("/")) {
      const op = (this.next() as { v: string }).v;
      a = { k: "bin", op, a, b: this.power() };
    }
    return a;
  }

  private power(): Node {
    let a = this.unary();
    while (this.isOp("^")) { this.next(); a = { k: "bin", op: "^", a, b: this.unary() }; }
    return a;
  }

  private unary(): Node {
    if (this.isOp("-") || this.isOp("+")) {
      const op = (this.next() as { v: string }).v;
      return { k: "un", op, a: this.unary() };
    }
    return this.postfix();
  }

  private postfix(): Node {
    let a = this.primary();
    while (this.peek()?.k === "pct") { this.next(); a = { k: "pct", a }; }
    return a;
  }

  private primary(): Node {
    const t = this.next();
    if (!t) return { k: "name" };
    if (t.k === "num") return { k: "lit", v: num(t.v) };
    if (t.k === "str") return { k: "lit", v: { t: "s", v: t.v } };
    if (t.k === "lp") {
      const inner = this.comparison();
      if (this.peek()?.k === "rp") this.next();
      return inner;
    }
    if (t.k === "ref") {
      if (this.peek()?.k === "colon") {
        this.next();
        const t2 = this.next();
        if (t2 && t2.k === "ref") return { k: "range", rect: rectOf(t.v, t2.v) };
        return { k: "name" };
      }
      return { k: "ref", ref: t.v };
    }
    if (t.k === "word") {
      const up = t.v.toUpperCase();
      if (this.peek()?.k === "lp") {
        this.next();
        const args: Node[] = [];
        if (this.peek()?.k !== "rp") {
          args.push(this.comparison());
          while (this.peek()?.k === "comma") { this.next(); args.push(this.comparison()); }
        }
        if (this.peek()?.k === "rp") this.next();
        return { k: "call", name: up, args };
      }
      if (up === "TRUE") return { k: "lit", v: { t: "b", v: true } };
      if (up === "FALSE") return { k: "lit", v: { t: "b", v: false } };
      return { k: "name" };
    }
    return { k: "name" };
  }
}

function collectRefs(node: Node, into: Set<string>): void {
  switch (node.k) {
    case "ref": into.add(node.ref); break;
    case "range": for (const r of rectCells(node.rect)) into.add(r); break;
    case "un": case "pct": collectRefs(node.a, into); break;
    case "bin": collectRefs(node.a, into); collectRefs(node.b, into); break;
    case "call": for (const a of node.args) collectRefs(a, into); break;
    default: break;
  }
}

// ---------- comparison ----------
function typeRank(v: Val): number {
  return v.t === "n" ? 0 : v.t === "s" ? 1 : 2;
}

function compareVals(a: Val, b: Val): number {
  // both non-blank, non-error
  const ra = typeRank(a), rb = typeRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (a.t === "n" && b.t === "n") return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  if (a.t === "s" && b.t === "s") {
    const x = a.v.toLowerCase(), y = b.v.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (a.t === "b" && b.t === "b") return a.v === b.v ? 0 : a.v ? 1 : -1;
  return 0;
}

function compareOp(op: string, a: Val, b: Val): Val {
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  let x = a, y = b;
  if (x.t === "blank" && y.t === "blank") return { t: "b", v: op === "=" || op === "<=" || op === ">=" };
  if (x.t === "blank") x = y.t === "n" ? num(0) : y.t === "s" ? { t: "s", v: "" } : { t: "b", v: false };
  if (y.t === "blank") y = x.t === "n" ? num(0) : x.t === "s" ? { t: "s", v: "" } : { t: "b", v: false };
  const c = compareVals(x, y);
  const r = op === "=" ? c === 0 : op === "<>" ? c !== 0 : op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0;
  return { t: "b", v: r };
}

// ---------- dates ----------
const DAY_MS = 86400000;
const EPOCH = Date.UTC(1899, 11, 30);

function dateSerial(y: number, m: number, d: number): Val {
  if (y < 1900 || y > 9999) return err(E_NUM);
  const serial = Math.round((Date.UTC(y, m - 1, d) - EPOCH) / DAY_MS);
  if (serial < 61 || serial > 2958465) return err(E_NUM);
  return num(serial);
}

function serialParts(serial: number): { y: number; m: number; d: number } | null {
  const s = Math.floor(serial);
  if (s < 61 || s > 2958465) return null;
  const dt = new Date(EPOCH + s * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

// ---------- workbook ----------
interface Sheet {
  cells: Map<string, Val>;       // literal cell values
  formulas: Map<string, Node>;   // parsed formulas
  circ: Set<string>;
  memo: Map<string, Val>;
}

function parseWorkbook(text: string): Sheet {
  const cells = new Map<string, Val>();
  const formulas = new Map<string, Node>();
  for (let line of text.split("\n")) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const ref = line.slice(0, tab);
    const content = line.slice(tab + 1);
    if (content.startsWith("=")) {
      formulas.set(ref, new Parser(tokenize(content.slice(1))).parse());
    } else if (content.startsWith("'")) {
      cells.set(ref, { t: "s", v: content.slice(1) });
    } else if (content === "TRUE" || content === "FALSE") {
      cells.set(ref, { t: "b", v: content === "TRUE" });
    } else if (/^-?\d+(?:\.\d+)?$/.test(content)) {
      cells.set(ref, num(Number(content)));
    } else {
      cells.set(ref, { t: "s", v: content });
    }
  }
  // circular references: nodes on a cycle of the formula reference graph
  const edges = new Map<string, string[]>();
  for (const [ref, ast] of formulas) {
    const refs = new Set<string>();
    collectRefs(ast, refs);
    edges.set(ref, [...refs].filter((r) => formulas.has(r)));
  }
  const circ = new Set<string>();
  const state = new Map<string, number>(); // 0 unvisited handled by absence, 1 in stack, 2 done
  const stack: string[] = [];
  const visit = (u: string): void => {
    state.set(u, 1);
    stack.push(u);
    for (const v of edges.get(u) ?? []) {
      const s = state.get(v) ?? 0;
      if (s === 0) visit(v);
      else if (s === 1) {
        for (let i = stack.indexOf(v); i < stack.length; i++) circ.add(stack[i]);
      }
    }
    stack.pop();
    state.set(u, 2);
  };
  for (const ref of formulas.keys()) if ((state.get(ref) ?? 0) === 0) visit(ref);
  return { cells, formulas, circ, memo: new Map() };
}

function cellValue(sheet: Sheet, ref: string): Val {
  if (sheet.circ.has(ref)) return err(E_CIRC);
  const ast = sheet.formulas.get(ref);
  if (ast) {
    const hit = sheet.memo.get(ref);
    if (hit) return hit;
    const v = evalNode(sheet, ast);
    sheet.memo.set(ref, v);
    return v;
  }
  return sheet.cells.get(ref) ?? BLANK;
}

// ---------- evaluation ----------
function evalNode(sheet: Sheet, node: Node): Val {
  switch (node.k) {
    case "lit": return node.v;
    case "name": return err(E_NAME);
    case "ref": return cellValue(sheet, node.ref);
    case "range": return err(E_VAL);
    case "pct": {
      const a = toNumber(evalNode(sheet, node.a));
      if (isErr(a)) return a;
      return num((a as { v: number }).v / 100);
    }
    case "un": {
      if (node.op === "+") return evalNode(sheet, node.a);
      const a = toNumber(evalNode(sheet, node.a));
      if (isErr(a)) return a;
      return num(-(a as { v: number }).v);
    }
    case "bin": return evalBin(sheet, node);
    case "call": return evalCall(sheet, node);
  }
}

function evalBin(sheet: Sheet, node: Extract<Node, { k: "bin" }>): Val {
  const op = node.op;
  if (["=", "<>", "<", ">", "<=", ">="].includes(op)) {
    const a = evalNode(sheet, node.a);
    if (isErr(a)) return a;
    const b = evalNode(sheet, node.b);
    if (isErr(b)) return b;
    return compareOp(op, a, b);
  }
  if (op === "&") {
    const a = toText(evalNode(sheet, node.a));
    if (isErr(a)) return a;
    const b = toText(evalNode(sheet, node.b));
    if (isErr(b)) return b;
    return { t: "s", v: (a as { v: string }).v + (b as { v: string }).v };
  }
  const a = toNumber(evalNode(sheet, node.a));
  if (isErr(a)) return a;
  const b = toNumber(evalNode(sheet, node.b));
  if (isErr(b)) return b;
  const x = (a as { v: number }).v, y = (b as { v: number }).v;
  let r: number;
  if (op === "+") r = x + y;
  else if (op === "-") r = x - y;
  else if (op === "*") r = x * y;
  else if (op === "/") {
    if (y === 0) return err(E_DIV);
    r = x / y;
  } else {
    if (x === 0 && y === 0) return err(E_NUM);
    if (x === 0 && y < 0) return err(E_DIV);
    r = Math.pow(x, y);
  }
  if (!Number.isFinite(r)) return err(E_NUM);
  return num(r);
}

function refCells(sheet: Sheet, node: Node): Val[] | null {
  if (node.k === "ref") return [cellValue(sheet, node.ref)];
  if (node.k === "range") return rectCells(node.rect).map((r) => cellValue(sheet, r));
  return null;
}

function lookup(value: Val, cells: Val[], type: number): number {
  // returns 0-based index or -1
  let found = -1;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c.t === "blank" || c.t === "e" || c.t !== value.t) continue;
    const cmp = compareVals(c, value);
    if (type === 0) {
      if (cmp === 0) return i;
    } else if (type === 1) {
      if (cmp > 0) break;
      found = i;
    } else {
      if (cmp < 0) break;
      found = i;
    }
  }
  return found;
}

function evalCall(sheet: Sheet, node: Extract<Node, { k: "call" }>): Val {
  const name = node.name;
  const args = node.args;
  const ev = (i: number) => evalNode(sheet, args[i]);

  if (name === "SUM" || name === "AVERAGE" || name === "MIN" || name === "MAX") {
    if (args.length < 1) return err(E_VAL);
    const nums: number[] = [];
    for (const arg of args) {
      const cells = refCells(sheet, arg);
      if (cells) {
        for (const c of cells) {
          if (isErr(c)) return c;
          if (c.t === "n") nums.push(c.v);
        }
      } else {
        const v = toNumber(evalNode(sheet, arg));
        if (isErr(v)) return v;
        nums.push((v as { v: number }).v);
      }
    }
    if (name === "MIN") return num(nums.length ? Math.min(...nums) : 0);
    if (name === "MAX") return num(nums.length ? Math.max(...nums) : 0);
    let sum = 0;
    for (const n of nums) sum += n;
    if (!Number.isFinite(sum)) return err(E_NUM);
    if (name === "SUM") return num(sum);
    if (nums.length === 0) return err(E_DIV);
    return num(sum / nums.length);
  }

  if (name === "COUNT") {
    if (args.length < 1) return err(E_VAL);
    let count = 0;
    for (const arg of args) {
      const cells = refCells(sheet, arg);
      if (cells) {
        for (const c of cells) if (c.t === "n") count++;
      } else {
        const v = evalNode(sheet, arg);
        if (v.t === "n" || v.t === "b") count++;
        else if (v.t === "s" && !isErr(toNumber(v))) count++;
      }
    }
    return num(count);
  }

  if (name === "CONCAT") {
    if (args.length < 1) return err(E_VAL);
    let out = "";
    for (const arg of args) {
      const cells = refCells(sheet, arg);
      const list = cells ?? [evalNode(sheet, arg)];
      for (const c of list) {
        const t = toText(c);
        if (isErr(t)) return t;
        out += (t as { v: string }).v;
      }
    }
    return { t: "s", v: out };
  }

  if (name === "IF") {
    if (args.length < 2 || args.length > 3) return err(E_VAL);
    const cond = toBool(ev(0));
    if (isErr(cond)) return cond;
    if ((cond as { v: boolean }).v) return ev(1);
    return args.length === 3 ? ev(2) : { t: "b", v: false };
  }

  if (name === "VLOOKUP") {
    if (args.length < 3 || args.length > 4) return err(E_VAL);
    const value = ev(0);
    if (isErr(value)) return value;
    if (value.t === "blank") return err(E_NA);
    const tableNode = args[1];
    if (tableNode.k !== "ref" && tableNode.k !== "range") return err(E_VAL);
    const rect = tableNode.k === "ref" ? rectOf(tableNode.ref, tableNode.ref) : tableNode.rect;
    const colV = toInt(ev(2));
    if (isErr(colV)) return colV;
    const col = (colV as { v: number }).v;
    let approx = true;
    if (args.length === 4) {
      const ap = toBool(ev(3));
      if (isErr(ap)) return ap;
      approx = (ap as { v: boolean }).v;
    }
    if (col < 1) return err(E_VAL);
    if (col > rect.c2 - rect.c1 + 1) return err(E_REF);
    const firstCol: Val[] = [];
    for (let r = rect.r1; r <= rect.r2; r++) firstCol.push(cellValue(sheet, refName(rect.c1, r)));
    const idx = lookup(value, firstCol, approx ? 1 : 0);
    if (idx < 0) return err(E_NA);
    return cellValue(sheet, refName(rect.c1 + col - 1, rect.r1 + idx));
  }

  if (name === "INDEX") {
    if (args.length < 2 || args.length > 3) return err(E_VAL);
    const rangeNode = args[0];
    if (rangeNode.k !== "ref" && rangeNode.k !== "range") return err(E_VAL);
    const rect = rangeNode.k === "ref" ? rectOf(rangeNode.ref, rangeNode.ref) : rangeNode.rect;
    const rows = rect.r2 - rect.r1 + 1;
    const cols = rect.c2 - rect.c1 + 1;
    const a1 = toInt(ev(1));
    if (isErr(a1)) return a1;
    let row: number, col: number;
    if (args.length === 2) {
      if (rows === 1 && cols > 1) { row = 1; col = (a1 as { v: number }).v; }
      else { row = (a1 as { v: number }).v; col = 1; }
    } else {
      const a2 = toInt(ev(2));
      if (isErr(a2)) return a2;
      row = (a1 as { v: number }).v;
      col = (a2 as { v: number }).v;
    }
    if (row < 1 || col < 1) return err(E_VAL);
    if (row > rows || col > cols) return err(E_REF);
    return cellValue(sheet, refName(rect.c1 + col - 1, rect.r1 + row - 1));
  }

  if (name === "MATCH") {
    if (args.length < 2 || args.length > 3) return err(E_VAL);
    const value = ev(0);
    if (isErr(value)) return value;
    if (value.t === "blank") return err(E_NA);
    const rangeNode = args[1];
    if (rangeNode.k !== "ref" && rangeNode.k !== "range") return err(E_VAL);
    const rect = rangeNode.k === "ref" ? rectOf(rangeNode.ref, rangeNode.ref) : rangeNode.rect;
    let type = 1;
    if (args.length === 3) {
      const tv = toInt(ev(2));
      if (isErr(tv)) return tv;
      const s = Math.sign((tv as { v: number }).v);
      type = s;
    }
    const rows = rect.r2 - rect.r1 + 1;
    const cols = rect.c2 - rect.c1 + 1;
    if (rows > 1 && cols > 1) return err(E_NA);
    const cells = rectCells(rect).map((r) => cellValue(sheet, r));
    const idx = lookup(value, cells, type);
    if (idx < 0) return err(E_NA);
    return num(idx + 1);
  }

  if (name === "LEFT" || name === "RIGHT") {
    if (args.length < 1 || args.length > 2) return err(E_VAL);
    const t = toText(ev(0));
    if (isErr(t)) return t;
    let n = 1;
    if (args.length === 2) {
      const nv = toInt(ev(1));
      if (isErr(nv)) return nv;
      n = (nv as { v: number }).v;
    }
    if (n < 0) return err(E_VAL);
    const s = (t as { v: string }).v;
    return { t: "s", v: name === "LEFT" ? s.slice(0, n) : s.slice(Math.max(0, s.length - n)) };
  }

  if (name === "LEN") {
    if (args.length !== 1) return err(E_VAL);
    const t = toText(ev(0));
    if (isErr(t)) return t;
    return num((t as { v: string }).v.length);
  }

  if (name === "DATE") {
    if (args.length !== 3) return err(E_VAL);
    const parts: number[] = [];
    for (let i = 0; i < 3; i++) {
      const v = toInt(ev(i));
      if (isErr(v)) return v;
      parts.push((v as { v: number }).v);
    }
    return dateSerial(parts[0], parts[1], parts[2]);
  }

  if (name === "YEAR" || name === "MONTH" || name === "DAY") {
    if (args.length !== 1) return err(E_VAL);
    const v = toNumber(ev(0));
    if (isErr(v)) return v;
    const p = serialParts((v as { v: number }).v);
    if (!p) return err(E_NUM);
    return num(name === "YEAR" ? p.y : name === "MONTH" ? p.m : p.d);
  }

  return err(E_NAME);
}

// ---------- output ----------
function formatValue(v: Val): string {
  switch (v.t) {
    case "blank": return "0";
    case "n": return String(v.v === 0 ? 0 : v.v);
    case "s": return JSON.stringify(v.v);
    case "b": return v.v ? "TRUE" : "FALSE";
    case "e": return v.v;
  }
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const sheet = parseWorkbook(readFileSync(join(INPUT_DIR, id, "workbook.txt"), "utf8"));
  const lines: string[] = [];
  for (const ref of sheet.formulas.keys()) {
    lines.push(`${ref}\t${formatValue(cellValue(sheet, ref))}\n`);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, "values.txt"), lines.join(""));
}
