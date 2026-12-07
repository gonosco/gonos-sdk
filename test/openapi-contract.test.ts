import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

function pathTemplate(expression: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(expression)) return expression.text;
  if (ts.isTemplateExpression(expression)) {
    return expression.head.text + expression.templateSpans.map(({ literal }) => "{}" + literal.text).join("");
  }
}

// Keep the old methods for callers on custom deployments. Any new wrapper
// needs a documented route. Remove entries when public support is added or
// the deprecated methods are removed.
const legacyOperations = new Set([
  "analytics.ts get /analytics/check-volume",
  "analytics.ts get /analytics/overview",
  "billing.ts get /billing/subscription",
  "disputes.ts post /disputes/{}/evidence",
  "usage.ts get /usage",
]);

it("calls a documented HTTP method and path from every resource wrapper", () => {
  const spec = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
  const operations = new Map<string, Record<string, unknown>>();
  for (const [path, methods] of Object.entries<Record<string, unknown>>(spec.paths)) {
    operations.set(path.replace(/\{[^}]+\}/g, "{}"), methods);
  }

  const directory = new URL("../src/resources/", import.meta.url);
  const problems: string[] = [];
  const legacySeen = new Set<string>();
  let requestCount = 0;
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".ts") || name === "base.ts") continue;
    const text = readFileSync(new URL(name, directory), "utf8");
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
        node.expression.name.text === "request") {
        requestCount++;
        const options = node.arguments[0];
        const properties = options && ts.isObjectLiteralExpression(options)
          ? options.properties.filter(ts.isPropertyAssignment) : [];
        const path = properties.find((property) => property.name.getText() === "path")?.initializer;
        const method = properties.find((property) => property.name.getText() === "method")?.initializer;
        const template = path && pathTemplate(path);
        const verb = method ? pathTemplate(method)?.toLowerCase() : "get";
        if (!template || !verb || !operations.get(`/api/v1${template}`)?.[verb]) {
          const key = `${name} ${verb} ${template}`;
          if (legacyOperations.has(key)) {
            legacySeen.add(key);
          } else {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            problems.push(`${name}:${line + 1} ${verb ?? "<dynamic method>"} ${template ?? "<dynamic path>"}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  expect(requestCount).toBeGreaterThan(0);
  expect(problems).toEqual([]);
  expect(legacySeen).toEqual(legacyOperations);
});
