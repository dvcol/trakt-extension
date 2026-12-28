import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

describe('project lint rules', () => {
  const linter = new ESLint();

  it.each([
    ['src/example.ts', 'import { missingExport } from "vue";\n\nexport { missingExport };', 'import/named'],
    ['src/example.ts', 'import { it } from "vitest";\n\nexport { it };', 'import/no-extraneous-dependencies'],
    ['src/example.ts', 'if (enabled) { function run() { return enabled; } run(); }', 'no-inner-declarations'],
    ['src/example.ts', 'while (true) { tick(); }', 'no-constant-condition'],
    ['src/example.test.ts', 'it.only("focused", () => expect(1).toBe(1));', 'vitest/no-focused-tests'],
    ['src/ExampleView.vue', '<template><MissingWidget /></template>', 'vue/no-undef-components'],
    ['src/ExampleView.vue', '<template><input type="color" /></template>', 'vuejs-accessibility/form-control-has-label'],
    ['src/index.html', '<script>var counter = 0;</script>', 'no-var'],
    ['README.md', '```ts\nexport const data: any = 1;\n```', '@typescript-eslint/no-explicit-any'],
    ['src/example.json', '{"key":1,"key":2}', 'jsonc/no-dupe-keys'],
    ['settings.yaml', 'key:\n', 'yml/no-empty-mapping-value'],
  ])('rejects $2 in $0', async (filePath, source, ruleId) => {
    expect.assertions(1);
    const results = await linter.lintText(source, { filePath });
    const violations = results.flatMap(result => result.messages.filter(message => message.severity === 2).map(message => message.ruleId));
    expect(violations).toContain(ruleId);
  });

  it('resolves Vue re-exports without disturbing side-effect imports', async () => {
    expect.assertions(2);
    const source = "import 'z';\nimport 'a';\nimport { computed, ref, watch } from 'vue';\n\nexport { computed, ref, watch };\n";
    const [result] = await new ESLint({ fix: true }).lintText(source, { filePath: 'src/example.ts' });
    expect(result.messages).toStrictEqual([]);
    expect(result.output ?? source).toBe(source);
  });
});
