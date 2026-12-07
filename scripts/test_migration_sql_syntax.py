"""Parse every Supabase migration and each PL/pgSQL routine body with pglast.

Run with pglast installed in an isolated Python environment. This test resolves
the migration directory from its own path, so it can be run with the working
directory and Python environment in a scratch directory outside the repository.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path
from typing import Any

from pglast import parse_plpgsql, parse_sql
from pglast.stream import RawStream


PROJECT_ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS_DIR = PROJECT_ROOT / "supabase" / "migrations"
EXTENSION_DRY_RUN_BUNDLE = PROJECT_ROOT / "docs" / "held-payout-extensions-dry-run.sql"
DOLLAR_QUOTE = re.compile(r"\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$")
SQL_ROUTINE_HINT = re.compile(
    r"^\s*(?:(?:--[^\n]*(?:\n|$))|(?:/\*.*?\*/\s*))*"
    r"(?:CREATE\s+(?:(?:OR\s+REPLACE)\s+)?(?:FUNCTION|PROCEDURE)|DO)\b",
    re.IGNORECASE | re.DOTALL,
)


def _options(node: Any) -> tuple[Any, ...]:
    if type(node).__name__ == "DoStmt":
        return node.args or ()
    return getattr(node, "options", None) or ()


def _option(node: Any, name: str) -> Any | None:
    return next((item for item in _options(node) if item.defname == name), None)


def _language(node: Any) -> str | None:
    option = _option(node, "language")
    if option is None:
        return None
    return getattr(option.arg, "sval", None)


def _is_plpgsql_routine(node: Any) -> bool:
    node_type = type(node).__name__
    language = _language(node)
    if node_type == "DoStmt":
        # PostgreSQL's default language for an anonymous DO block is plpgsql.
        return language is None or language.lower() == "plpgsql"
    return node_type == "CreateFunctionStmt" and language is not None and language.lower() == "plpgsql"


def _is_sql_function(node: Any) -> bool:
    language = _language(node)
    return type(node).__name__ == "CreateFunctionStmt" and language is not None and language.lower() == "sql"


def _routine_body(node: Any) -> str:
    option = _option(node, "as")
    if option is None:
        return ""
    value = option.arg
    if isinstance(value, tuple):
        return "\n".join(getattr(item, "sval", "") for item in value)
    return getattr(value, "sval", "")


def _routine_name(node: Any) -> str:
    if type(node).__name__ == "DoStmt":
        return "DO block"
    return ".".join(part.sval for part in node.funcname)


def _embedded_dollar_quoted_strings(source: str):
    """Yield dollar-quoted bodies nested inside a PL/pgSQL routine body."""
    cursor = 0
    while match := DOLLAR_QUOTE.search(source, cursor):
        delimiter = match.group(0)
        end = source.find(delimiter, match.end())
        if end < 0:
            return
        yield source[match.end() : end]
        cursor = end + len(delimiter)


def _parse_routine_and_nested_ddl(
    node: Any,
    label: str,
    seen: set[str],
) -> int:
    """Parse a PL/pgSQL routine and any function DDL stored in its dollar strings."""
    statement = RawStream()(node)
    if statement in seen:
        return 0
    seen.add(statement)

    parse_plpgsql(statement)
    parsed_bodies = 1
    for embedded in _embedded_dollar_quoted_strings(_routine_body(node)):
        if not SQL_ROUTINE_HINT.search(embedded):
            continue
        nested_statements = parse_sql(embedded)
        for nested in nested_statements:
            if _is_plpgsql_routine(nested.stmt):
                parsed_bodies += _parse_routine_and_nested_ddl(
                    nested.stmt,
                    f"{label} (embedded {_routine_name(nested.stmt)})",
                    seen,
                )
    return parsed_bodies


class MigrationSqlSyntaxTest(unittest.TestCase):
    def test_every_migration_and_plpgsql_body_parses(self) -> None:
        migrations = sorted(MIGRATIONS_DIR.glob("*.sql"))
        self.assertTrue(migrations, f"No SQL migrations found in {MIGRATIONS_DIR}")
        self.assertTrue(EXTENSION_DRY_RUN_BUNDLE.is_file(), f"Held-payout extensions dry-run SQL bundle missing: {EXTENSION_DRY_RUN_BUNDLE}")
        sql_files = [(migration, migration.name) for migration in migrations]
        sql_files.append((EXTENSION_DRY_RUN_BUNDLE, "docs/held-payout-extensions-dry-run.sql"))

        routine_count = 0
        seen_routines: set[str] = set()
        for sql_path, label in sql_files:
            source = sql_path.read_text(encoding="utf-8")
            try:
                statements = parse_sql(source)
            except Exception as exc:
                self.fail(f"PostgreSQL SQL parse failed in {label}: {exc}")

            for statement_index, raw_statement in enumerate(statements, start=1):
                node = raw_statement.stmt
                if not _is_plpgsql_routine(node):
                    continue
                routine_label = f"{label}, statement {statement_index}, {_routine_name(node)}"
                try:
                    routine_count += _parse_routine_and_nested_ddl(node, routine_label, seen_routines)
                except Exception as exc:
                    self.fail(f"PL/pgSQL parse failed in {routine_label}: {exc}")

        self.assertGreater(routine_count, 0, "No PL/pgSQL bodies were parsed")
        print(f"Parsed {len(migrations)} migrations, the new-migration-only rollback bundle, and {routine_count} PL/pgSQL bodies")

    def test_every_language_sql_function_body_parses(self) -> None:
        migrations = sorted(MIGRATIONS_DIR.glob("*.sql"))
        self.assertTrue(migrations, f"No SQL migrations found in {MIGRATIONS_DIR}")
        self.assertTrue(EXTENSION_DRY_RUN_BUNDLE.is_file(), f"Held-payout extensions dry-run SQL bundle missing: {EXTENSION_DRY_RUN_BUNDLE}")
        sql_files = [(migration, migration.name) for migration in migrations]
        sql_files.append((EXTENSION_DRY_RUN_BUNDLE, "docs/held-payout-extensions-dry-run.sql"))

        sql_function_count = 0
        for sql_path, label in sql_files:
            try:
                statements = parse_sql(sql_path.read_text(encoding="utf-8"))
            except Exception as exc:
                self.fail(f"PostgreSQL SQL parse failed in {label}: {exc}")

            for statement_index, raw_statement in enumerate(statements, start=1):
                node = raw_statement.stmt
                if not _is_sql_function(node):
                    continue
                routine_label = f"{label}, statement {statement_index}, {_routine_name(node)}"
                body = _routine_body(node)
                self.assertTrue(body.strip(), f"LANGUAGE sql function body missing in {routine_label}")
                try:
                    parse_sql(body)
                except Exception as exc:
                    self.fail(f"LANGUAGE sql function body parse failed in {routine_label}: {exc}")
                sql_function_count += 1

        self.assertGreater(sql_function_count, 0, "No LANGUAGE sql function bodies were parsed")
        print(f"Parsed {sql_function_count} LANGUAGE sql function bodies")


if __name__ == "__main__":
    unittest.main(verbosity=2)
