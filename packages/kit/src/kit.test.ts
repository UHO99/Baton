/** 키트: 옵션 짐작, 파일 계획(합치기·건너뛰기), 그리고 훅이 실제로 막는지 (stdin JSON 으로 실행) */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";
import { azurePipelines, detectInfra, INFRA_SCRIPT, infraArgs, BB_DB_BEGIN, BB_DB_END, bitbucketDbBlock, bitbucketDbFile, bitbucketPipelines, changes, ciWorkflow, detect, GITLAB_DB_INCLUDE, gitlabCi, withDbInclude, installedVersion, isKitFile, mergeSettings, modulesFor, plan, taskNames, usesHooksPath } from "./index.js";

const reader = (files: Record<string, string>) => (p: string) => files[p] ?? null;
/** 파일 묶음 → [읽기, 목록(하위 폴더는 끝에 /)] */
const tree = (files: Record<string, string>): [(p: string) => string | null, (d: string) => string[]] => [
  reader(files),
  (d) => {
    const pre = d ? `${d}/` : "";
    const names = new Set<string>();
    for (const p of Object.keys(files).filter((x) => x.startsWith(pre))) {
      const rest = p.slice(pre.length);
      names.add(rest.includes("/") ? `${rest.split("/")[0]}/` : rest);
    }
    return [...names];
  },
];
const HOOKS = join(__dirname, "..", "files", ".claude", "hooks");

describe("짐작과 계획", () => {
  it("lock 파일과 scripts 로 명령을 짐작한다", () => {
    const o = detect(reader({ "pnpm-lock.yaml": "", "package.json": JSON.stringify({ packageManager: "pnpm@10.1.0", scripts: { typecheck: "tsc", lint: "eslint .", test: "vitest run" } }), ".nvmrc": "v24\n", "drizzle.config.ts": "" }));
    expect(o).toMatchObject({ packageManager: "pnpm", pinnedPackageManager: true, nodeVersion: "24", checkCommand: "pnpm run typecheck", lintCommand: "pnpm run lint", testCommand: "pnpm run test", dbGuard: true });
    expect(detect(reader({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }))).toMatchObject({ packageManager: "npm", testCommand: "", dbGuard: false });
  });

  it("빈 저장소: 모두 새로 만든다. 다시 계획하면 바뀌는 것이 없다", () => {
    const o = detect(reader({ "package.json": JSON.stringify({ scripts: { test: "vitest" } }) }));
    const first = plan(o, reader({}));
    const paths = first.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining([".claude/KIT.md", ".claude/settings.json", ".claude/kit.json", ".claude/hooks/block-env-print.mjs", ".claude/skills/qa-review/SKILL.md", ".claude/agents/qa-reviewer.md", ".claude/commands/lesson.md", "CLAUDE.md", ".gitattributes", ".githooks/pre-push", ".github/workflows/ci.yml", ".github/pull_request_template.md", ".github/CODEOWNERS"]));
    expect(first.every((f) => f.action === "create")).toBe(true);
    expect(first.find((f) => f.path === ".githooks/pre-push")!.executable).toBe(true);
    const repo = Object.fromEntries(first.map((f) => [f.path, f.text]));
    expect(changes(plan(o, reader(repo)))).toEqual([]);
    expect(installedVersion(reader(repo))).toBe("11");
  });

  it("기존 파일: settings.json·CLAUDE.md 는 합치고, kit.json·남의 ci.yml 은 그대로 둔다", () => {
    const o = { ...detect(reader({})), modules: ["claude", "ci"] as ("claude" | "ci")[] };
    const settings = JSON.stringify({ permissions: { deny: ["Bash(rm -rf:*)"], allow: ["Bash(ls)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-hook.sh" }] }] }, model: "opus" });
    const files = plan(o, reader({ ".claude/settings.json": settings, "CLAUDE.md": "# 우리 규칙\n", ".claude/kit.json": '{"version":"1","checkCommand":"make check"}', ".github/workflows/ci.yml": "name: ours\n" }));
    const s = JSON.parse(files.find((f) => f.path === ".claude/settings.json")!.text);
    expect(s.model).toBe("opus");
    expect(s.permissions.allow).toEqual(["Bash(ls)"]);
    expect(s.permissions.deny).toEqual(expect.arrayContaining(["Bash(rm -rf:*)", "Read(**/.env)"]));
    expect(s.hooks.PreToolUse[0].hooks[0].command).toBe("my-hook.sh");
    expect(s.hooks.PreToolUse[0].hooks.length).toBe(7);
    expect(mergeSettings(mergeSettings(settings))).toBe(mergeSettings(settings));
    expect(files.find((f) => f.path === "CLAUDE.md")).toMatchObject({ action: "merge", text: expect.stringMatching(/^# 우리 규칙\n[\s\S]*@\.claude\/KIT\.md\n$/) });
    const cfg = files.find((f) => f.path === ".claude/kit.json")!;
    expect(cfg.action).toBe("merge"); // 고친 검사 명령은 두고 버전·설치 기록만
    expect(JSON.parse(cfg.text)).toMatchObject({ version: "11", checkCommand: "make check", installed: expect.objectContaining({ ".claude/KIT.md": expect.any(String) }) });
    expect(files.find((f) => f.path === ".github/workflows/ci.yml")!.action).toBe("skip");
    expect(files.some((f) => f.path.startsWith(".githooks/"))).toBe(false);
  });

  it("이미 쓰던 저장소: 직접 고친 키트 파일과 원래 있던 같은 이름의 파일은 덮어쓰지 않고, 고치지 않은 예전 판은 새 판으로", () => {
    const o = detect(reader({ "package.json": "{}" }));
    const repo = Object.fromEntries(plan(o, reader({})).map((f) => [f.path, f.text]));
    const old = "# 예전 키트 판\n";
    // 키트가 넣은 예전 판 (설치 기록 해시가 맞음) · 사람이 고친 것 · 원래 있던 같은 이름 파일
    const cfg = JSON.parse(repo[".claude/kit.json"]!);
    cfg.installed[".claude/agents/designer.md"] = createHash("sha256").update(old).digest("hex").slice(0, 16);
    delete cfg.installed[".claude/agents/architect.md"];
    const mine = { ...repo, ".claude/kit.json": JSON.stringify(cfg), ".claude/agents/designer.md": old, ".claude/agents/qa-reviewer.md": "# 우리 팀이 고친 판\n", ".claude/agents/architect.md": "# 원래 있던 우리 architect\n" };
    const by = Object.fromEntries(plan(o, reader(mine)).map((f) => [f.path, f]));
    expect(by[".claude/agents/designer.md"]!.action).toBe("update");
    expect(by[".claude/agents/qa-reviewer.md"]).toMatchObject({ action: "skip", note: expect.stringContaining("직접 고친") });
    expect(by[".claude/agents/architect.md"]).toMatchObject({ action: "skip", note: expect.stringContaining("원래 있던") });
  });

  it("husky·lefthook 이 훅을 맡고 있으면 hooksPath 대신 그쪽 pre-push 에서 부른다", () => {
    const husky = detect(reader({ "package.json": JSON.stringify({ devDependencies: { husky: "^9" } }) }), (d) => (d === ".husky" ? ["pre-commit", "pre-push"] : []));
    expect(husky.hookManager).toBe("husky");
    expect(usesHooksPath(husky)).toBe(false);
    const f = plan(husky, reader({ ".husky/pre-push": "npm test\n" })).find((x) => x.path === ".husky/pre-push")!;
    expect(f).toMatchObject({ action: "merge", text: 'npm test\nnode .githooks/pre-push.mjs "$@"\n' });
    const lh = detect(reader({ "package.json": "{}", "lefthook.yml": "pre-push:\n" }));
    expect(lh.hookManager).toBe("lefthook");
    expect(plan(lh, reader({ "lefthook.yml": "pre-push:\n" })).find((x) => x.path === "lefthook.yml")).toMatchObject({ action: "skip", note: expect.stringContaining("pre-push") });
    expect(usesHooksPath(detect(reader({ "package.json": "{}" })))).toBe(true);
  });

  it("pre-commit 이 훅을 맡고 있으면 hooksPath 를 바꾸지 않고(바꾸면 pre-commit 이 꺼짐) local pre-push 훅을 더하라고 알린다", () => {
    const files = { "package.json": "{}", ".pre-commit-config.yaml": "repos: []\n" };
    const o = detect(reader(files));
    expect(o.hookManager).toBe("pre-commit");
    expect(usesHooksPath(o)).toBe(false);
    const f = plan(o, reader(files)).find((x) => x.path === ".pre-commit-config.yaml")!;
    expect(f).toMatchObject({ action: "skip" });
    expect(f.note).toContain("stages: [pre-push]");
    expect(f.note).toContain("pre-commit install --hook-type pre-push");
    // husky 가 함께 있으면 husky 가 먼저
    expect(detect(reader({ ...files, "package.json": JSON.stringify({ devDependencies: { husky: "^9" } }) })).hookManager).toBe("husky");
  });

  it("GitHub CODEOWNERS: 루트·docs/ 에 이미 있으면 .github/ 에 새로 넣지 않는다 (GitHub 은 .github/ 를 먼저 읽어 기존 규칙을 덮는다)", () => {
    const base = { "package.json": "{}" };
    for (const where of ["CODEOWNERS", "docs/CODEOWNERS"]) {
      const files = { ...base, [where]: "* @team\n" };
      const out = plan(detect(reader(files)), reader(files));
      expect(out.some((f) => f.path === ".github/CODEOWNERS")).toBe(false);
      expect(out.find((f) => f.path === where)).toMatchObject({ action: "skip", note: expect.stringContaining("그대로 씁니다") });
    }
    expect(plan(detect(reader(base)), reader(base)).find((f) => f.path === ".github/CODEOWNERS")).toMatchObject({ action: "create" });
  });

  it("다른 CI 워크플로가 있으면 CI 묶음은 기본으로 빼고, 골라 넣으면 겹친다고 알린다", () => {
    const list = (d: string) => (d === ".github/workflows" ? ["test.yml", "release.yaml"] : []);
    const o = detect(reader({ "package.json": "{}" }), list);
    expect(o.modules).not.toContain("ci");
    const f = plan({ ...o, modules: ["ci"], testCommand: "npm test" }, reader({}), list).find((x) => x.path === ".github/workflows/ci.yml")!;
    expect(f.note).toContain("test.yml, release.yaml");
  });

  it("CI 는 PR 과 보호 브랜치에 바로 push 한 것 모두에서 돈다", () => {
    const o = detect(reader({ "package.json": "{}" }));
    const yml = ciWorkflow({ ...o, protectedBranches: ["main", "release"] });
    expect(yml).toContain('on:\n  pull_request:\n  push:\n    branches: ["main","release"]\n  workflow_dispatch: {}');
    expect(ciWorkflow({ ...o, protectedBranches: [] })).not.toContain("  push:");
  });

  it("Node 가 아닌 저장소와 모노레포의 검사 명령을 짐작한다", () => {
    expect(detect(reader({ "pyproject.toml": "[tool.ruff]\n[project.optional-dependencies]\ndev=['pytest','mypy']\n", "uv.lock": "" }))).toMatchObject({
      stack: "python",
      checkCommand: "uv run mypy .",
      lintCommand: "uv run ruff check .",
      testCommand: "uv run pytest",
      installCommand: expect.stringContaining("uv sync"),
    });
    expect(detect(reader({ "go.mod": "module x\n" }))).toMatchObject({ stack: "go", checkCommand: "go vet ./...", testCommand: "go test ./..." });
    expect(detect(reader({ "Cargo.toml": "[package]\n" }))).toMatchObject({ stack: "rust", testCommand: "cargo test" });
    expect(detect(reader({ "package.json": "{}", "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "packages: ['apps/*']\n" }))).toMatchObject({
      checkCommand: "pnpm -r --if-present run typecheck",
      testCommand: "pnpm -r --if-present run test",
    });
    const py = ciWorkflow(detect(reader({ "requirements.txt": "pytest\n" })));
    expect(py).toContain("actions/setup-python@v5");
    expect(py).toContain("pip install -r requirements.txt");
    expect(py).not.toContain("setup-node");
    expect(ciWorkflow(detect(reader({ "go.mod": "" })))).toContain("go-version-file: go.mod");
  });

  it("Java(Maven·Gradle)·.NET·Ruby·PHP 의 검사 명령과 CI 준비 단계를 짐작한다", () => {
    /** 파일 묶음 → read·list 둘 다 */
    const repo = (files: Record<string, string>) =>
      [
        reader(files),
        (dir: string) =>
          Object.keys(files)
            .filter((f) => (dir ? f.startsWith(`${dir}/`) : true) && !f.slice(dir ? dir.length + 1 : 0).includes("/"))
            .map((f) => f.slice(dir ? dir.length + 1 : 0)),
      ] as const;
    const d = (files: Record<string, string>) => detect(...repo(files));

    const maven = d({ "pom.xml": "<properties><java.version>17</java.version></properties><plugin>spotless-maven-plugin</plugin>", mvnw: "" });
    expect(maven).toMatchObject({ stack: "java", javaBuild: "maven", javaVersion: "17", checkCommand: "./mvnw -B -q test-compile", lintCommand: "./mvnw -B -q spotless:check", testCommand: "./mvnw -B test" });
    expect(ciWorkflow(maven)).toContain('java-version: "17"');
    expect(ciWorkflow(maven)).toContain("cache: maven");

    const gradle = d({ "build.gradle.kts": "kotlin { jvmToolchain(21) }\nplugins { id(\"org.jlleitschuh.gradle.ktlint\") }", gradlew: "" });
    expect(gradle).toMatchObject({ javaBuild: "gradle", javaVersion: "21", checkCommand: "./gradlew classes testClasses", lintCommand: "./gradlew ktlintCheck", testCommand: "./gradlew test" });
    expect(d({ "build.gradle": "" })).toMatchObject({ checkCommand: "gradle classes testClasses" }); // 래퍼가 없으면 설치된 gradle

    const net = d({ "Shop.sln": "", "global.json": '{ "sdk": { "version": "9.0.100" } }' });
    expect(net).toMatchObject({ stack: "dotnet", dotnetVersion: "9.0.x", checkCommand: "dotnet build --no-restore -warnaserror", testCommand: "dotnet test --no-restore" });
    expect(ciWorkflow(net)).toContain("global-json-file: global.json");
    expect(ciWorkflow(d({ "src.csproj": "" }))).toContain('dotnet-version: "8.0.x"');

    const rails = d({ Gemfile: "gem 'rails'\ngem \"rspec-rails\"\ngem 'rubocop-rails'\n", ".ruby-version": "ruby-3.2.2\n", "package.json": '{ "scripts": { "build": "esbuild" } }' });
    expect(rails).toMatchObject({ stack: "ruby", rubyVersion: "3.2.2", lintCommand: "bundle exec rubocop", testCommand: "bundle exec rspec", checkCommand: "" });
    expect(ciWorkflow(rails)).toContain("bundler-cache: true");
    expect(ciWorkflow(rails)).not.toContain("setup-node");

    // Laravel: 화면용 package.json(dev·build 만)이 있어도 PHP 로 본다
    const laravel = d({
      "composer.json": JSON.stringify({ require: { php: "^8.2" }, "require-dev": { "larastan/larastan": "^2", "laravel/pint": "^1", "phpunit/phpunit": "^11" } }),
      "package.json": '{ "scripts": { "dev": "vite", "build": "vite build" } }',
    });
    expect(laravel).toMatchObject({ stack: "php", phpVersion: "8.2", checkCommand: "vendor/bin/phpstan analyse --no-progress", lintCommand: "vendor/bin/pint --test", testCommand: "vendor/bin/phpunit" });
    expect(ciWorkflow(laravel)).toContain("shivammathur/setup-php@v2");
    // package.json 에 검사 스크립트가 있으면 Node 가 먼저
    expect(d({ "composer.json": "{}", "package.json": '{ "scripts": { "test": "vitest" } }' }).stack).toBe("node");
  });

  it("여러 언어가 섞인 저장소: 폴더마다 언어·검사 명령을 짐작하고, CI 는 폴더마다 따로 돈다", () => {
    const o = detect(
      ...tree({
        "README.md": "",
        "backend/pom.xml": "<project><properties><java.version>17</java.version></properties></project>",
        "backend/mvnw": "",
        "web/package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest run" } }),
        "web/package-lock.json": "{}",
        "services/billing/go.mod": "module billing\n",
        "docs/package.json": JSON.stringify({ scripts: { test: "x" } }),
        "node_modules/x/package.json": "{}",
        "tools/README.md": "",
      }),
    );
    expect(o.checkCommand).toBe("");
    expect(o.parts).toEqual([
      expect.objectContaining({ dir: "backend", stack: "java", javaVersion: "17", checkCommand: "./mvnw -B -q test-compile", testCommand: "./mvnw -B test" }),
      expect.objectContaining({ dir: "services/billing", stack: "go", testCommand: "go test ./..." }),
      expect.objectContaining({ dir: "web", stack: "node", packageManager: "npm", checkCommand: "npm run typecheck", testCommand: "npm run test" }),
    ]);
    const y = ciWorkflow(o);
    expect(y).toContain("  backend-test:\n    name: backend 시험");
    expect(y).toMatch(/ {2}web-typecheck:[\s\S]*?working-directory: web[\s\S]*?cache-dependency-path: web\/package-lock\.json[\s\S]*?- run: npm ci\n {6}- run: npm run typecheck/);
    expect(y).toContain("go-version-file: services/billing/go.mod");
    expect(y).toContain("  services-billing-test:");
    expect(y).toContain("java-version: \"17\"");
    const cfg = JSON.parse(plan(o, reader({})).find((f) => f.path === ".claude/kit.json")!.text);
    expect(cfg.parts.map((x: { dir: string }) => x.dir)).toEqual(["backend", "services/billing", "web"]);
    expect(cfg.version).toBe("11");

    // Rails + 화면 폴더: 루트는 Ruby, frontend 는 Node 로 따로
    const rails = detect(...tree({ Gemfile: "gem 'rspec-rails'\n", "frontend/package.json": JSON.stringify({ scripts: { lint: "eslint ." } }), "frontend/pnpm-lock.yaml": "" }));
    expect(rails).toMatchObject({ stack: "ruby", testCommand: "bundle exec rspec", parts: [{ dir: "frontend", packageManager: "pnpm", lintCommand: "pnpm run lint" }] });
    expect(ciWorkflow(rails)).toContain("cache-dependency-path: frontend/pnpm-lock.yaml");
    // 루트의 같은 언어 도구가 닿는 폴더는 따로 두지 않는다 (pnpm 워크스페이스·Maven 모듈)
    expect(detect(...tree({ "package.json": "{}", "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "", "apps/web/package.json": JSON.stringify({ scripts: { test: "v" } }) })).parts).toBeUndefined();
    expect(detect(...tree({ "pom.xml": "<project/>", "core/pom.xml": "<project/>" })).parts).toBeUndefined();
    // 워크스페이스가 아닌 Node 루트 + Python 폴더 → Python 만 따로, lock 파일 없으면 npm install
    const ml = detect(...tree({ "package.json": JSON.stringify({ scripts: { test: "jest" } }), "ml/requirements.txt": "pytest\n" }));
    expect(ml.parts).toEqual([expect.objectContaining({ dir: "ml", stack: "python", testCommand: "pytest" })]);
    expect(ciWorkflow(ml)).toMatch(/- run: npm install\n/);
    // 폴더에 DB 설정이 있으면 DB 쓰기 막기를 켠다
    expect(detect(...tree({ "api/package.json": JSON.stringify({ scripts: { test: "x" } }), "api/drizzle.config.ts": "" })).dbGuard).toBe(true);
  });

  it("이미 넣은 kit.json: 폴더별 검사가 없으면 더하고, 있으면 사람이 고친 것으로 두고 건드리지 않는다", () => {
    const [read, list] = tree({ "api/go.mod": "module a\n", "web/package.json": JSON.stringify({ scripts: { test: "x" } }) });
    const o = detect(read, list);
    const add = JSON.parse(plan(o, reader({ ".claude/kit.json": '{"version":"3","checkCommand":"make"}' })).find((f) => f.path === ".claude/kit.json")!.text);
    expect(add).toMatchObject({ checkCommand: "make", version: "11", parts: [{ dir: "api" }, { dir: "web" }] });
    const mine = '{"version":"3","parts":[{"dir":"api","testCommand":"make test"}]}';
    const keep = JSON.parse(plan(o, reader({ ".claude/kit.json": mine })).find((f) => f.path === ".claude/kit.json")!.text);
    expect(keep.parts).toEqual([{ dir: "api", testCommand: "make test" }]);
  });

  it("C/C++(CMake·Makefile)·Flutter/Dart·Android·Swift(SwiftPM·Xcode) 의 검사 명령과 CI 준비 단계를 짐작한다", () => {
    const cm = detect(...tree({ "CMakeLists.txt": "project(x)\nenable_testing()\nadd_test(NAME t COMMAND t)\n" }));
    expect(cm).toMatchObject({ stack: "cpp", checkCommand: expect.stringContaining("cmake --build build"), testCommand: "ctest --test-dir build -C Debug --output-on-failure" });
    expect(detect(...tree({ "CMakeLists.txt": "project(x)\n" })).testCommand).toBe("");
    expect(detect(...tree({ Makefile: "CC=gcc\nall:\n\t$(CC) main.c\ncheck:\n\t./t\n" }))).toMatchObject({ stack: "cpp", checkCommand: "make", testCommand: "make check" });
    // 명령 모음일 뿐인 Makefile 은 C 로 보지 않는다
    expect(detect(...tree({ Makefile: "deploy:\n\tkubectl apply -f k8s/\n" })).stack).toBe("node");
    expect(ciWorkflow(cm)).toMatch(/runs-on: ubuntu-latest\n[\s\S]*?- uses: actions\/checkout@v4\n {6}- run: cmake -S \. -B build/);

    const fl = detect(...tree({ "pubspec.yaml": "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n", "test/widget_test.dart": "", "android/build.gradle": "plugins { id 'com.android.application' }", "ios/Runner.xcodeproj/project.pbxproj": "" }));
    expect(fl).toMatchObject({ stack: "dart", flutter: true, installCommand: "flutter pub get", checkCommand: "flutter analyze", testCommand: "flutter test" });
    expect(fl.parts).toBeUndefined(); // android/·ios/ 는 Flutter 가 빌드한다
    expect(ciWorkflow(fl)).toContain("subosito/flutter-action@v2");
    const dart = detect(...tree({ "pubspec.yaml": "name: lib\n" }));
    expect(dart).toMatchObject({ stack: "dart", flutter: false, checkCommand: "dart analyze", testCommand: "" });
    expect(ciWorkflow(dart)).toContain("dart-lang/setup-dart@v1");

    const an = detect(...tree({ "build.gradle.kts": 'plugins { id("com.android.application") version "8.5.0" apply false }', gradlew: "", "app/build.gradle.kts": "android { namespace = \"x\" }" }));
    expect(an).toMatchObject({ stack: "java", android: true, javaVersion: "17", checkCommand: "./gradlew compileDebugSources compileDebugUnitTestSources", lintCommand: "./gradlew lintDebug", testCommand: "./gradlew testDebugUnitTest" });
    expect(ciWorkflow(an)).toContain("timeout-minutes: 40");

    expect(detect(...tree({ "Package.swift": "// swift-tools-version:5.9\n", ".swiftlint.yml": "" }))).toMatchObject({ stack: "swift", checkCommand: "swift build --build-tests", lintCommand: "swiftlint --strict", testCommand: "swift test" });
    const ios = detect(...tree({ "Shop.xcodeproj/project.pbxproj": "" }));
    expect(ios).toMatchObject({ stack: "swift", runner: "macos-latest", testCommand: expect.stringContaining('xcodebuild test -project "Shop.xcodeproj" -scheme "Shop"') });
    expect(ciWorkflow(ios)).toContain("runs-on: macos-latest");
    // 여러 언어 저장소의 폴더로도
    expect(detect(...tree({ "package.json": JSON.stringify({ scripts: { test: "x" } }), "native/CMakeLists.txt": "project(n)\n", "mobile/pubspec.yaml": "dependencies:\n  flutter:\n    sdk: flutter\n" })).parts).toEqual([
      expect.objectContaining({ dir: "mobile", stack: "dart", flutter: true }),
      expect.objectContaining({ dir: "native", stack: "cpp" }),
    ]);
  });

  it("Python: Poetry·PDM·Pipenv·Hatch·uv·dependency-groups 마다 설치 명령과 실행 앞말을 고른다", () => {
    const dev = '[tool.poetry]\nname = "x"\n[tool.poetry.group.dev.dependencies]\npytest = "*"\nmypy = "*"\nruff = "*"\n';
    expect(detect(...tree({ "pyproject.toml": dev, "poetry.lock": "" }))).toMatchObject({
      stack: "python",
      installCommand: "pip install poetry && poetry install --no-interaction --all-extras",
      checkCommand: "poetry run mypy .",
      lintCommand: "poetry run ruff check .",
      testCommand: "poetry run pytest",
    });
    expect(detect(...tree({ "pyproject.toml": "[project]\nname='x'\n[tool.pdm.dev-dependencies]\ntest = ['pytest']\n" }))).toMatchObject({ installCommand: "pip install pdm && pdm install -G :all", testCommand: "pdm run pytest" });
    expect(detect(...tree({ Pipfile: "[dev-packages]\npytest = '*'\n", "Pipfile.lock": "{}" }))).toMatchObject({ stack: "python", installCommand: "pip install pipenv && pipenv install --dev --deploy", testCommand: "pipenv run pytest" });
    expect(detect(...tree({ "pyproject.toml": "[project]\nname='x'\n[tool.hatch.envs.default]\ndependencies = ['pytest']\n" }))).toMatchObject({ installCommand: "pip install hatch && hatch env create", testCommand: "hatch run pytest" });
    expect(detect(...tree({ "pyproject.toml": "[project]\nname='x'\n[dependency-groups]\ndev = ['pytest']\n" })).installCommand).toBe("pip install --upgrade pip && pip install -e . --group dev");
    // 빌드 설정만 hatch 인 것은 pip 로
    expect(detect(...tree({ "pyproject.toml": "[build-system]\nbuild-backend='hatchling.build'\n[tool.hatch.build]\n" })).installCommand).toBe('pip install -e ".[dev]" || pip install -e .');
    expect(detect(...tree({ "pyproject.toml": "[project]\n", "uv.lock": "" })).installCommand).toContain("uv sync");
  });

  it("Deno: tasks 가 있으면 그것을, 없으면 deno check·lint·fmt·test 를 짐작하고 CI 에 setup-deno 를 넣는다", () => {
    expect(taskNames('{ // 주석\n "tasks": { "dev": "deno run main.ts", "test": { "command": "deno test -A", "dependencies": ["check"] }, "check": "deno check" }, "imports": { "x": "y" } }')).toEqual(["dev", "test", "check"]);
    const d = detect(...tree({ "deno.json": '{ "tasks": { "test": "deno test -A" } }', "deno.lock": "", "main_test.ts": "" }));
    expect(d).toMatchObject({ stack: "deno", installCommand: "deno install", checkCommand: "deno check", lintCommand: "deno lint && deno fmt --check", testCommand: "deno task test" });
    expect(detect(...tree({ "deno.jsonc": "{}", "main.ts": "" })).testCommand).toBe("");
    expect(detect(...tree({ "deno.jsonc": "{}", "src/util.test.ts": "" })).testCommand).toBe("deno test --allow-all");
    const ci = ciWorkflow(d);
    expect(ci).toContain("denoland/setup-deno@v2");
    expect(ci).toContain("deno-version: v2.x");
    expect(ci).toContain("- run: deno install");
  });

  it("Terraform: 상태 저장소 없이 validate·fmt(·tflint), terraform test 는 넣지 않는다. 하위 폴더 infra/ 도", () => {
    const t = detect(...tree({ "main.tf": 'terraform { required_version = ">= 1.6" }', ".terraform-version": "1.9.5\n", ".tflint.hcl": "" }));
    expect(t).toMatchObject({
      stack: "terraform",
      terraformVersion: "1.9.5",
      checkCommand: "terraform init -backend=false -input=false && terraform validate",
      lintCommand: "terraform fmt -check -recursive && tflint --init && tflint --recursive",
      testCommand: "",
    });
    const ci = ciWorkflow(t);
    expect(ci).toContain("hashicorp/setup-terraform@v4");
    expect(ci).toContain('terraform_version: "1.9.5"');
    expect(ci).toContain("terraform-linters/setup-tflint@v4");
    const app = detect(...tree({ "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "infra/main.tf": "", "infra/modules/vpc/main.tf": "" }));
    expect(app.parts).toEqual([expect.objectContaining({ dir: "infra", stack: "terraform", lintCommand: "terraform fmt -check -recursive" })]);
    expect(ciWorkflow(app)).toContain("working-directory: infra");
  });

  it("GitLab: .gitlab-ci.yml·MR 틀·.gitlab/CODEOWNERS 를 넣고 .github/ 는 넣지 않는다. 남의 .gitlab-ci.yml 은 그대로", () => {
    const repo = { "package.json": JSON.stringify({ packageManager: "pnpm@10.1.0", scripts: { typecheck: "tsc", lint: "eslint .", test: "vitest" } }), "pnpm-lock.yaml": "", "infra/main.tf": "", Dockerfile: "FROM x" };
    const [r, l] = tree(repo);
    const o = detect(r, l, "gitlab");
    expect(o.modules).toEqual(["claude", "githooks", "ci", "pr"]);
    const files = plan(o, r, l, "gitlab");
    const paths = files.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining([".gitlab-ci.yml", ".gitlab/merge_request_templates/Default.md", ".gitlab/CODEOWNERS"]));
    expect(paths.some((p) => p.startsWith(".github/"))).toBe(false);
    expect(files.find((f) => f.path === ".gitlab/CODEOWNERS")!.text).toContain("/.gitlab/");
    const ci = files.find((f) => f.path === ".gitlab-ci.yml")!.text;
    expect(ci).toContain('    - if: $CI_PIPELINE_SOURCE == "merge_request_event"');
    expect(ci).toContain("    on_new_commit: interruptible");
    expect(ci).toMatch(/^typecheck:\n  # 타입 검사\n  extends: \.cp-check\n  image: "node:22"\n[\s\S]*?    - "npm install -g corepack && corepack enable"\n    - "pnpm install --frozen-lockfile"\n  script:\n    - "pnpm run typecheck"/m);
    expect(ci).toMatch(/^test:\n[\s\S]*?    TZ: "Asia\/Seoul"/m);
    // 폴더별: infra 는 Terraform 이미지(entrypoint 비움)에서 cd 하고
    expect(ci).toMatch(/^infra-lint:\n  # infra 린트\n  extends: \.cp-check\n  image:\n    name: "hashicorp\/terraform:latest"\n    entrypoint: \[""\]\n[\s\S]*?    - cd "infra"/m);
    expect(ci).toContain('    - "hadolint --failure-threshold error Dockerfile"');
    // 일정·기본 브랜치 push 파이프라인은 열어 두고, 검사 작업은 MR·손으로 돌릴 때만
    expect(ci).toContain('    - if: $CI_PIPELINE_SOURCE == "schedule"');
    expect(ci).toContain('.cp-check:\n  rules:\n    - if: $CI_PIPELINE_SOURCE == "merge_request_event"\n    - if: $CI_PIPELINE_SOURCE == "web" && $CP_DB_PIPELINE != "1"');
    expect(ci).not.toContain("include:");
    expect(modulesFor("gitlab").ci.label).toBe("GitLab CI");
    expect(modulesFor("github").ci.label).toBe("GitHub Actions CI");

    // 이미 다른 .gitlab-ci.yml 이 있으면 ci 는 기본으로 빼고, 골라도 건드리지 않는다. 루트 CODEOWNERS 가 있으면 만들지 않는다
    const [r2, l2] = tree({ ...repo, ".gitlab-ci.yml": "stages: [build]\n", CODEOWNERS: "* @a\n" });
    expect(detect(r2, l2, "gitlab").modules).toEqual(["claude", "githooks", "pr"]);
    const f2 = plan({ ...o, modules: ["ci", "pr"] }, r2, l2, "gitlab");
    expect(f2.find((f) => f.path === ".gitlab-ci.yml")).toMatchObject({ action: "skip" });
    expect(f2.some((f) => f.path === ".gitlab/CODEOWNERS")).toBe(false);
    // 키트가 넣은 것은 고친다
    const [r3, l3] = tree({ ...repo, ".gitlab-ci.yml": "# Baton 키트가 넣은 CI. 옛날 판\n" });
    expect(plan({ ...o, modules: ["ci"] }, r3, l3, "gitlab").find((f) => f.path === ".gitlab-ci.yml")).toMatchObject({ action: "update" });
    // DB 파이프라인이 키트 .gitlab-ci.yml 끝에 include 를 붙였으면, 키트를 다시 넣어도 그대로 (같은 글)
    const kitCi = gitlabCi(o);
    const [r4, l4] = tree({ ...repo, ".gitlab-ci.yml": withDbInclude(kitCi), ".gitlab/control-plane-db.yml": "x" });
    expect(plan({ ...o, modules: ["ci"] }, r4, l4, "gitlab").find((f) => f.path === ".gitlab-ci.yml")).toMatchObject({ action: "same" });
    expect(withDbInclude(kitCi).endsWith(`\n\n${GITLAB_DB_INCLUDE}`)).toBe(true);
  });

  it("Azure DevOps: azure-pipelines.yml(언어 이미지를 docker 로)·PR 틀(.azuredevops)을 넣고 .github/·CODEOWNERS 는 넣지 않는다. 남의 azure-pipelines.yml 은 그대로", () => {
    const repo = { "package.json": JSON.stringify({ packageManager: "pnpm@10.1.0", scripts: { typecheck: "tsc", lint: "eslint .", test: "vitest" } }), "pnpm-lock.yaml": "", "infra/main.tf": "", Dockerfile: "FROM x" };
    const [r, l] = tree(repo);
    const o = detect(r, l, "azure");
    expect(o.modules).toEqual(["claude", "githooks", "ci", "pr"]);
    const files = plan(o, r, l, "azure");
    const paths = files.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining(["azure-pipelines.yml", ".azuredevops/pull_request_template.md"]));
    expect(paths.some((p) => p.startsWith(".github/") || p.startsWith(".gitlab") || p.endsWith("CODEOWNERS"))).toBe(false);
    const ci = files.find((f) => f.path === "azure-pipelines.yml")!.text;
    // YAML pr 트리거는 Azure Repos 에서 쓰지 않는다 (빌드 유효성 검사로 등록)
    expect(ci).toContain("\ntrigger: none\n");
    expect(ci).not.toMatch(/^pr:/m);
    expect(ci).toContain('  - job: typecheck\n    displayName: "타입 검사"\n    pool:\n      vmImage: ubuntu-latest\n    timeoutInMinutes: 20\n    steps:\n      - checkout: self\n      - script: |\n');
    expect(ci).toContain(`docker run --rm --entrypoint sh -v "$(Build.SourcesDirectory):/src" -w /src`);
    expect(ci).toContain("node:22 -c 'set -e; npm install -g corepack && corepack enable; pnpm install --frozen-lockfile; pnpm run typecheck'");
    expect(ci).toContain("-e TZ='Asia/Seoul'");
    // 폴더별: infra 는 Terraform 이미지에서 cd (작업 이름은 영문·숫자·_ 만)
    expect(ci).toContain("  - job: infra_lint\n");
    expect(ci).toContain(String.raw`hashicorp/terraform:latest -c 'set -e; cd '\''infra'\''; terraform fmt -check -recursive'`);
    expect(ci).toContain("hadolint --failure-threshold error - < 'Dockerfile'");
    // 작은따옴표가 든 명령도 sh 로 안전하게
    expect(azurePipelines({ ...o, parts: [], dockerfiles: [], lintCommand: "", testCommand: "", checkCommand: "echo 'hi'" })).toContain(String.raw`pnpm install --frozen-lockfile; echo '\''hi'\'''`);
    expect(modulesFor("azure").ci.label).toBe("Azure Pipelines");

    // 이미 다른 azure-pipelines.yml 이 있으면 ci 는 기본으로 빼고, 골라도 건드리지 않는다
    const [r2, l2] = tree({ ...repo, "azure-pipelines.yml": "trigger: [main]\n" });
    expect(detect(r2, l2, "azure").modules).toEqual(["claude", "githooks", "pr"]);
    expect(plan({ ...o, modules: ["ci"] }, r2, l2, "azure").find((f) => f.path === "azure-pipelines.yml")).toMatchObject({ action: "skip" });
    // 키트가 넣은 것은 고친다
    const [r3, l3] = tree({ ...repo, "azure-pipelines.yml": "# Baton 키트가 넣은 CI. 옛날 판\n" });
    expect(plan({ ...o, modules: ["ci"] }, r3, l3, "azure").find((f) => f.path === "azure-pipelines.yml")).toMatchObject({ action: "update" });
    // 검사 명령이 없으면 안내만 하는 작업 하나
    expect(azurePipelines({ ...o, parts: [], dockerfiles: [], checkCommand: "", lintCommand: "", testCommand: "" })).toContain("- job: noop");
  });

  it("Bitbucket: bitbucket-pipelines.yml(PR 마다 동시에, 단계마다 언어 이미지)만 넣고 PR 틀·CODEOWNERS·.github 는 넣지 않는다. 남의 파일은 그대로", () => {
    const repo = { "package.json": JSON.stringify({ packageManager: "pnpm@10.1.0", scripts: { typecheck: "tsc", lint: "eslint .", test: "vitest" } }), "pnpm-lock.yaml": "", "infra/main.tf": "", Dockerfile: "FROM x" };
    const [r, l] = tree(repo);
    const o = detect(r, l, "bitbucket");
    // Bitbucket Cloud 는 파일로 된 PR 틀이 없다
    expect(o.modules).toEqual(["claude", "githooks", "ci"]);
    const files = plan({ ...o, modules: ["claude", "githooks", "ci", "pr"] }, r, l, "bitbucket");
    const paths = files.map((f) => f.path);
    expect(paths).toContain("bitbucket-pipelines.yml");
    expect(paths.some((p) => p.startsWith(".github/") || p.startsWith(".gitlab") || p.startsWith(".azuredevops") || p.endsWith("CODEOWNERS"))).toBe(false);
    const ci = files.find((f) => f.path === "bitbucket-pipelines.yml")!.text;
    expect(ci).toContain("pipelines:\n  pull-requests:\n    '**':\n      - parallel:\n");
    expect(ci).toContain(
      '          - step:\n              name: "타입 검사"\n              image: "node:22"\n              max-time: 20\n              script:\n                - "export NODE_OPTIONS=\\"--max-old-space-size=4096\\""\n',
    );
    expect(ci).toContain('                - "export TZ=\\"Asia/Seoul\\""\n');
    // 폴더별: infra 는 Terraform 이미지에서 cd
    expect(ci).toContain('              name: "infra 린트"\n              image: "hashicorp/terraform:latest"\n');
    expect(ci).toContain('                - "cd \\"infra\\""\n                - "terraform fmt -check -recursive"\n');
    expect(ci).toContain('                - "hadolint --failure-threshold error Dockerfile"');
    expect(modulesFor("bitbucket").ci.label).toBe("Bitbucket Pipelines");
    // 단계가 하나면 parallel 없이 (parallel 은 둘 이상이어야 한다), 없으면 안내 단계 하나
    const one = plan({ ...o, parts: [], dockerfiles: [], checkCommand: "", lintCommand: "" }, r, l, "bitbucket").find((f) => f.path === "bitbucket-pipelines.yml")!.text;
    expect(one).not.toContain("parallel");
    expect(one).toContain("    '**':\n      - step:\n          name: \"시험\"\n");
    const none = plan({ ...o, parts: [], dockerfiles: [], checkCommand: "", lintCommand: "", testCommand: "" }, r, l, "bitbucket").find((f) => f.path === "bitbucket-pipelines.yml")!.text;
    expect(none).toContain('name: "검사 명령 없음"');
    // Xcode 는 자체 macOS 러너
    const [rs, ls] = tree({ "Package.swift": "", "App.xcodeproj/project.pbxproj": "" });
    const so = detect(rs, ls, "bitbucket");
    if (so.runner === "macos-latest") expect(plan(so, rs, ls, "bitbucket").find((f) => f.path === "bitbucket-pipelines.yml")!.text).toContain("runs-on:\n                - self.hosted\n                - macos");

    // 이미 다른 bitbucket-pipelines.yml 이 있으면 ci 는 기본으로 빼고, 골라도 건드리지 않는다
    const [r2, l2] = tree({ ...repo, "bitbucket-pipelines.yml": "pipelines:\n  default: []\n" });
    expect(detect(r2, l2, "bitbucket").modules).toEqual(["claude", "githooks"]);
    expect(plan({ ...o, modules: ["ci"] }, r2, l2, "bitbucket").find((f) => f.path === "bitbucket-pipelines.yml")).toMatchObject({ action: "skip" });
    const [r3, l3] = tree({ ...repo, "bitbucket-pipelines.yml": "# Baton 키트가 넣은 CI. 옛날 판\n" });
    expect(plan({ ...o, modules: ["ci"] }, r3, l3, "bitbucket").find((f) => f.path === "bitbucket-pipelines.yml")).toMatchObject({ action: "update" });
  });

  it("인프라 파일 짐작: compose·Helm 차트(하위 차트 빼고)·kustomize(overlays 만)·Kubernetes YAML 폴더. docs·예제는 보지 않는다", () => {
    const [, l] = tree({
      "docker-compose.yml": "", "docker-compose.override.yml": "", "services/api/compose.yaml": "", "services/api/package.json": "{}",
      "charts/app/Chart.yaml": "", "charts/app/charts/redis/Chart.yaml": "", "charts/app/templates/k8s/d.yaml": "",
      "k8s/base/kustomization.yaml": "", "k8s/base/d.yaml": "", "k8s/overlays/prod/kustomization.yaml": "", "k8s/overlays/dev/kustomization.yaml": "",
      "manifests/a.yaml": "", "manifests/sub/b.yml": "", "docs/k8s/x.yaml": "", "examples/compose.yaml": "", "my dir/k8s/c.yaml": "", "kube/README.md": "",
    });
    expect(detectInfra(l)).toEqual({
      compose: ["docker-compose.yml", "services/api/compose.yaml"],
      charts: ["charts/app"],
      kustomize: ["k8s/overlays/prod", "k8s/overlays/dev"],
      manifests: ["manifests", "my dir/k8s"],
    });
    // overlays 가 없으면 base·components 가 아닌 kustomization 모두, 그것뿐이면 base 도
    expect(detectInfra(tree({ "deploy/app/kustomization.yaml": "", "deploy/base/kustomization.yaml": "" })[1])).toEqual({ kustomize: ["deploy/app"] });
    expect(detectInfra(tree({ "k8s/base/kustomization.yaml": "" })[1])).toEqual({ kustomize: ["k8s/base"] });
    expect(detectInfra(tree({ "Chart.yaml": "", "templates/a.yaml": "" })[1])).toBeUndefined();
    expect(detectInfra(tree({ "src/a.ts": "" })[1])).toBeUndefined();
    // 공백 든 경로는 따옴표로
    expect(infraArgs({ infra: { manifests: ["my dir/k8s"], compose: ["compose.yaml"] } })).toBe("--manifests 'my dir/k8s' --compose compose.yaml");
    expect(infraArgs({ infra: { manifests: ["k8s"], compose: ["compose.yaml"] } }, "k8s")).toBe("--manifests k8s");
  });

  it("인프라 검사 CI: GitHub·Azure 는 ubuntu 에서 한 작업, GitLab·Bitbucket 은 alpine(Kubernetes)·docker CLI(compose) 로 나눠서. 스크립트는 ci 묶음과 함께", () => {
    const files = { "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "package-lock.json": "", "compose.yaml": "", "k8s/d.yaml": "", "charts/web/Chart.yaml": "" };
    const [r, l] = tree(files);
    const o = detect(r, l);
    expect(o.infra).toEqual({ compose: ["compose.yaml"], charts: ["charts/web"], manifests: ["k8s"] });
    const all = `sh ${INFRA_SCRIPT} --chart charts/web --manifests k8s --compose compose.yaml`;
    expect(ciWorkflow(o)).toContain(`  infra:\n    name: 인프라 검사 (Kubernetes·Helm·docker compose)\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    steps:\n      - uses: actions/checkout@v4\n      - run: ${JSON.stringify(all)}\n`);
    expect(azurePipelines(o)).toContain(`      - script: ${JSON.stringify(all)}\n`);
    const gl = gitlabCi(o);
    expect(gl).toContain(`k8s-check:\n  # Kubernetes·Helm·kustomize (kubeconform)\n  extends: .cp-check\n  image: "alpine:3.20"\n  timeout: 15 minutes\n  script:\n    - "sh ${INFRA_SCRIPT} --chart charts/web --manifests k8s"\n`);
    expect(gl).toContain(`compose-check:\n  # docker compose 파일 검사\n  extends: .cp-check\n  image: "docker:cli"\n`);
    const bb = bitbucketPipelines(o);
    expect(bb).toContain('              name: "Kubernetes·Helm 검사"\n              image: "alpine:3.20"\n');
    expect(bb).toContain(`                - "sh ${INFRA_SCRIPT} --compose compose.yaml"`);
    // 스크립트는 ci 묶음과 함께 (실행 권한), claude 묶음만 고르면 넣지 않는다
    expect(plan(o, r, l).find((f) => f.path === INFRA_SCRIPT)).toMatchObject({ action: "create", executable: true });
    expect(plan({ ...o, modules: ["claude"] }, r, l).some((f) => f.path === INFRA_SCRIPT)).toBe(false);
    expect(plan({ ...o, infra: undefined }, r, l).some((f) => f.path === INFRA_SCRIPT)).toBe(false);
    expect(plan(o, r, l).find((f) => f.path === ".gitattributes")!.text).toContain(".claude/ci/* text eol=lf");
    // 인프라가 없으면 작업도 없다
    const plain = detect(...tree({ "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "package-lock.json": "" }));
    expect(ciWorkflow(plain)).not.toContain("infra");
    expect(gitlabCi(plain)).not.toContain("k8s-check");
  });

  const SCRIPT = join(__dirname, "..", "files", ".claude", "ci", "infra-check.sh");
  const hasSh = spawnSync("sh", ["-c", "command -v mktemp"]).status === 0;
  it.skipIf(!hasSh)("인프라 검사 스크립트: 차트는 의존 저장소 더하기→받기→lint→template→kubeconform, 하나가 실패해도 끝까지 보고 실패로 끝난다", () => {
    const home = mkdtempSync(join(tmpdir(), "cp-infra-"));
    const bin = join(home, ".cp-bin");
    mkdirSync(bin, { recursive: true });
    const log = join(home, "log.txt");
    // 가짜 도구: 받은 인자를 적고, FAIL_<도구> 가 그 인자에 들어 있으면 실패
    const fake = (name: string, extra = "") =>
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log.replace(/\\/g, "/")}"\n${extra}case "$*" in *"$FAIL_${name.toUpperCase()}"*) [ -n "$FAIL_${name.toUpperCase()}" ] && exit 1;; esac\nexit 0\n`, { mode: 0o755 });
    fake("kubeconform");
    fake("helm", 'if [ "$1" = template ]; then echo "kind: Deployment"; fi\n');
    fake("kustomize", 'if [ "$1" = build ]; then echo "kind: Service"; fi\n');
    fake("docker");
    const repo = join(home, "repo");
    mkdirSync(join(repo, "charts", "app"), { recursive: true });
    writeFileSync(join(repo, "charts", "app", "Chart.yaml"), 'apiVersion: v2\nname: app\ndependencies:\n  - name: redis\n    repository: "https://charts.example.test/stable"\n  - name: db\n    repository: oci://registry.example.test/charts\n');
    const run = (args: string[], env: Record<string, string> = {}) => {
      writeFileSync(log, "");
      const r = spawnSync("sh", [SCRIPT, ...args], { cwd: repo, env: { ...process.env, HOME: home, FAIL_KUBECONFORM: "", FAIL_HELM: "", FAIL_KUSTOMIZE: "", FAIL_DOCKER: "", ...env }, encoding: "utf8" });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, "utf8").trim().split("\n") };
    };
    const ok = run(["--chart", "charts/app", "--kustomize", "k8s/prod", "--manifests", "k8s", "--compose", "compose.yaml"]);
    expect(ok.status).toBe(0);
    expect(ok.calls[0]).toBe("helm repo add cp-1 https://charts.example.test/stable");
    expect(ok.calls.slice(1, 4)).toEqual(["helm dependency build charts/app", "helm lint charts/app", "helm template cp charts/app"]);
    expect(ok.calls[4]).toMatch(/^kubeconform -strict -ignore-missing-schemas -summary .+chart\.yaml$/);
    expect(ok.calls[5]).toBe("kustomize build k8s/prod");
    expect(ok.calls.slice(7)).toEqual(["kubeconform -strict -ignore-missing-schemas -summary k8s", "docker compose -f compose.yaml config --quiet --no-env-resolution"]);
    // lint 가 실패해도 나머지(compose)는 돌고, 마지막에 실패
    const bad = run(["--chart", "charts/app", "--compose", "compose.yaml"], { FAIL_HELM: "lint" });
    expect(bad.status).toBe(1);
    expect(bad.out).toContain("실패: helm lint (charts/app)");
    expect(bad.calls.at(-1)).toContain("docker compose");
    expect(run(["--nope", "x"]).status).toBe(1);
  });

  it("Bitbucket DB 묶음: 키트 파일 끝에 붙이고, 바꾸면 그 자리만, 키트를 다시 만들어도 남긴다. 남의 파일에는 넣지 않는다", () => {
    const block = `${BB_DB_BEGIN} (설명) ---\n  custom:\n    control-plane-db:\n      - step:\n          script: [echo db]\n${BB_DB_END}`;
    const block2 = block.replace("echo db", "echo db2");
    const [r, l] = tree({ "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "package-lock.json": "" });
    const o = detect(r, l, "bitbucket");
    const kitYml = bitbucketPipelines(o);
    const withDb = bitbucketDbFile(kitYml, block)!;
    expect(withDb).toBe(`${kitYml.replace(/\s*$/, "")}\n${block}\n`);
    expect(bitbucketDbBlock(withDb)).toBe(block);
    // 바꾸면 그 자리만 (CRLF 파일도)
    expect(bitbucketDbFile(withDb.replace(/\n/g, "\r\n"), block2)).toBe(withDb.replace(block, block2));
    // 파일이 없으면 묶음만 든 파일 (키트 표시가 있어 키트가 이어서 쓴다)
    const only = bitbucketDbFile(null, block)!;
    expect(only).toMatch(/^# Baton 키트가 넣은 Bitbucket Pipelines 파일/);
    expect(only).toContain(`\npipelines:\n${block}\n`);
    expect(detect(...tree({ "bitbucket-pipelines.yml": only }), "bitbucket").modules).toContain("ci");
    // 남의 파일은 null, 그래도 사람이 묶음을 넣어 두었으면 그 자리는 고친다
    const foreign = "image: node:22\npipelines:\n  default:\n    - step:\n        script: [npm test]\n";
    expect(bitbucketDbFile(foreign, block)).toBeNull();
    expect(bitbucketDbFile(`${foreign}${block}\n`, block2)).toBe(`${foreign}${block2}\n`);
    // 키트를 다시 만들어도 묶음은 그대로 (같으면 "same")
    const [r2, l2] = tree({ "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "package-lock.json": "", "bitbucket-pipelines.yml": withDb });
    expect(plan({ ...o, modules: ["ci"] }, r2, l2, "bitbucket").find((f) => f.path === "bitbucket-pipelines.yml")).toMatchObject({ action: "same" });
    const [r3, l3] = tree({ "package.json": JSON.stringify({ scripts: { test: "vitest", lint: "eslint ." } }), "package-lock.json": "", "bitbucket-pipelines.yml": withDb });
    const regen = plan(detect(r3, l3, "bitbucket"), r3, l3, "bitbucket").find((f) => f.path === "bitbucket-pipelines.yml")!;
    expect(regen.action).toBe("update");
    expect(bitbucketDbBlock(regen.text)).toBe(block);
    expect(regen.text).toContain('name: "린트"');
  });

  it("GitLab CI: 언어마다 이미지와 준비 명령, Xcode 는 macOS 러너 태그", () => {
    const img = (files: Record<string, string>) => [...gitlabCi(detect(...tree(files))).matchAll(/^  image: "([^"]+)"/gm)].map((m) => m[1]);
    expect(img({ "pyproject.toml": "[tool.poetry]\n[tool.poetry.group.dev.dependencies]\npytest='*'\n", "poetry.lock": "" })).toEqual(["python:3.12"]);
    expect(img({ "pom.xml": "<project></project>", mvnw: "" })).toEqual(["eclipse-temurin:21", "eclipse-temurin:21"]);
    expect(img({ "pom.xml": "<project></project>" })[0]).toBe("maven:3-eclipse-temurin-21");
    expect(img({ "global.json": '{"sdk":{"version":"9.0.100"}}', "a.sln": "" })[0]).toBe("mcr.microsoft.com/dotnet/sdk:9.0");
    expect(img({ "deno.json": "{}", "main_test.ts": "" })).toEqual(["denoland/deno:latest", "denoland/deno:latest", "denoland/deno:latest"]);
    expect(img({ "go.mod": "module a", ".golangci.yml": "" })).toEqual(["golang:latest", "golangci/golangci-lint:latest", "golang:latest"]);
    expect(img({ "package.json": JSON.stringify({ scripts: { test: "bun test" } }), "bun.lock": "" })).toEqual(["oven/bun:1"]);
    const php = gitlabCi(detect(...tree({ "composer.json": JSON.stringify({ require: { php: "^8.2" }, "require-dev": { "phpunit/phpunit": "*" } }) })));
    expect(php).toContain('image: "php:8.2-cli"');
    expect(php).toContain("getcomposer.org/installer");
    const ios = gitlabCi(detect(...tree({ "Shop.xcodeproj/project.pbxproj": "" })));
    expect(ios).toContain("  tags:\n    - saas-macos-medium-m1");
    expect(ios).not.toMatch(/^  image:/m);
    expect(ios).toContain("timeout: 40 minutes");
    const tf = gitlabCi(detect(...tree({ "main.tf": "", ".tflint.hcl": "" })));
    expect(tf).toContain("tflint_linux_amd64.zip");
  });

  it("Dockerfile 은 CI 에서 hadolint 로 (오류만 실패)", () => {
    const o = detect(...tree({ "package.json": JSON.stringify({ scripts: { test: "x" } }), Dockerfile: "FROM node:22", "api/Dockerfile.prod": "FROM x", "api/go.mod": "module a", "web/x.txt": "" }));
    expect(o.dockerfiles).toEqual(["Dockerfile", "api/Dockerfile.prod"]);
    const ci = ciWorkflow(o);
    expect(ci).toContain("  dockerfile-lint:");
    expect(ci).toContain("dockerfile: api/Dockerfile.prod");
    expect(ci).toContain("failure-threshold: error");
    expect(detect(...tree({ "package.json": "{}" })).dockerfiles).toBeUndefined();
  });

  it("Windows 의 git 훅은 ./mvnw·vendor/bin/phpunit 을 cmd 가 읽는 모양으로 바꿔 돌린다", async () => {
    const src = readFileSync(join(__dirname, "..", "files", ".githooks", "pre-push.mjs"), "utf8");
    const body = /const forShell = \(cmd\) => \(process\.platform === "win32" \? (.+) : cmd\);/.exec(src)![1]!;
    const forShell = new Function("cmd", `return ${body};`) as (c: string) => string;
    expect(forShell("./mvnw -B test")).toBe(".\\mvnw -B test");
    expect(forShell("composer install && vendor/bin/phpunit")).toBe("composer install && vendor\\bin\\phpunit");
    expect(forShell("go test ./...")).toBe("go test ./...");
    const { forShell: lib } = await import(join(HOOKS, "lib.mjs").replace(/\\/g, "/").replace(/^([A-Za-z]):/, "file:///$1:"));
    expect(typeof lib).toBe("function");
  });

  it("CI: 명령이 있는 일만 만들고, pnpm 버전·시간대를 넣는다", () => {
    const y = ciWorkflow({ ...detect(reader({})), packageManager: "pnpm", pinnedPackageManager: false, checkCommand: "pnpm run typecheck", lintCommand: "", testCommand: "pnpm test" });
    expect(y).toContain("pnpm/action-setup@v4");
    expect(y).toContain("version: 10");
    expect(y).toContain("pnpm install --frozen-lockfile");
    expect(y).toContain("typecheck:");
    expect(y).not.toContain("  lint:");
    expect(y).toContain("TZ: Asia/Seoul");
  });
});

/** 훅 실행: exit 2 면 막음 */
function hook(name: string, input: unknown, cwd?: string) {
  const r = spawnSync(process.execPath, [join(HOOKS, name)], { input: JSON.stringify({ cwd, ...(input as object) }), encoding: "utf8" });
  return { blocked: r.status === 2, err: r.stderr };
}
const bash = (command: string, cwd?: string) => ({ tool_name: "Bash", tool_input: { command }, cwd });

function repo(kit: object, branch = "feat/x") {
  const d = mkdtempSync(join(tmpdir(), "kit-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: d, stdio: "pipe" });
  g("init", "-q", "-b", branch);
  g("config", "user.email", "dev@example.test");
  g("config", "user.name", "dev");
  mkdirSync(join(d, ".claude"), { recursive: true });
  writeFileSync(join(d, ".claude", "kit.json"), JSON.stringify(kit));
  return { dir: d, g };
}

// 훅 시험은 node 를 여러 번 띄운다. 전체 시험을 함께 돌리면 5초를 넘길 때가 있어 넉넉히 준다
describe("훅", { timeout: 30_000 }, () => {
  it("block-env-print: .env 읽기·출력은 막고, 예시 파일·process.env·커밋 메시지는 통과", () => {
    expect(hook("block-env-print.mjs", { tool_name: "Read", tool_input: { file_path: "/a/b/.env.local" } }).blocked).toBe(true);
    expect(hook("block-env-print.mjs", { tool_name: "Read", tool_input: { file_path: "/a/.env.example" } }).blocked).toBe(false);
    expect(hook("block-env-print.mjs", { tool_name: "Grep", tool_input: { pattern: "KEY", glob: "**/.env*", output_mode: "content" } }).blocked).toBe(true);
    expect(hook("block-env-print.mjs", { tool_name: "Grep", tool_input: { pattern: "KEY", glob: "**/.env*", output_mode: "files_with_matches" } }).blocked).toBe(false);
    for (const c of ["cat .env", "grep DATABASE .env.production", "node -e \"require('fs').readFileSync('.env')\"", "tail -n 5 apps/api/.env"]) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(true);
    for (const c of ["cat .env.example", "echo $NODE_ENV && node -p process.env.HOME", 'git commit -m "add .env to gitignore"', "grep -l SECRET .env", "ls -a"]) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(false);
  });

  it("block-env-print: 검색어 자리의 .env 는 파일이 아니라 통과, 파일 자리·Windows 경로·파이프는 막음", () => {
    const pass = [
      'git status --short -uall | grep -iE "secret|\\.env" | head',
      'git status --short | grep -vE "^\\?\\? (apps|docs)/"; git check-ignore -q .env && echo ignored',
      "rg -n '\\.env' src --glob '*.ts'",
      "grep -e '.env' -r src",
      "grep -o 'DATABASE_URL=' .env",
      "grep -c KEY .env.local",
      "git check-ignore .env",
    ];
    const stop = [
      'grep -iE "x" .env',
      "cat .env | sort",
      "git status && cat .env.local",
      "cat < .env",
      "grep -e KEY .env",
      "grep 'DATABASE_URL=' .env",
      "type C:\\proj\\.env",
      'cat "C:\\Users\\me\\app\\.env"',
      "Select-String -Path .env -Pattern KEY",
      "rg TOKEN apps/api/.env",
      "grep -A 3 KEY .env.production",
      "echo .env | xargs cat",
    ];
    for (const c of pass) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(false);
    for (const c of stop) expect(hook("block-env-print.mjs", bash(c)).blocked, c).toBe(true);
  });

  it("protect-branch: 보호 브랜치 commit·push 와 --base 없는 PR 을 막고, 허용 목록은 통과", () => {
    const { dir, g } = repo({ protectedBranches: ["main", "develop"] }, "main");
    expect(hook("protect-branch.mjs", bash('git commit -m "x"', dir)).blocked).toBe(true);
    expect(hook("protect-branch.mjs", bash("git -C . push", dir)).blocked).toBe(true);
    g("checkout", "-q", "-b", "feat/a");
    expect(hook("protect-branch.mjs", bash('git commit -m "x"', dir)).blocked).toBe(false);
    expect(hook("protect-branch.mjs", bash("git push origin develop", dir)).blocked).toBe(true);
    expect(hook("protect-branch.mjs", bash("git push -u origin feat/a", dir)).blocked).toBe(false);
    expect(hook("protect-branch.mjs", bash('gh pr create --title "x" --body "y"', dir)).blocked).toBe(true);
    expect(hook("protect-branch.mjs", bash('gh pr create --base develop --title "x"', dir)).blocked).toBe(false);
    writeFileSync(join(dir, ".claude", "branch-allowlist.txt"), "# 주석\ndev@example.test\n");
    expect(hook("protect-branch.mjs", bash("git push origin develop", dir)).blocked).toBe(false);
  });

  it("check-before-commit: 검사 명령이 실패하면 커밋을 막는다 (코드 파일이 staged 일 때만)", () => {
    const { dir, g } = repo({ checkCommand: `node -e "console.error('error TS2322: nope'); process.exit(1)"` });
    writeFileSync(join(dir, "a.md"), "doc");
    g("add", "a.md");
    expect(hook("check-before-commit.mjs", bash('git commit -m "doc"', dir)).blocked).toBe(false);
    writeFileSync(join(dir, "a.ts"), "const x: number = 'a'");
    g("add", "a.ts");
    const r = hook("check-before-commit.mjs", bash('git commit -m "code"', dir));
    expect(r.blocked).toBe(true);
    expect(r.err).toContain("error TS2322");
    expect(hook("check-before-commit.mjs", bash("git status", dir)).blocked).toBe(false);
  });

  it("폴더별 검사: push 전에는 바뀐 폴더의 명령만 그 폴더에서, 커밋 전에는 바뀐 폴더의 타입 검사만 돈다", () => {
    const mark = (name: string) => `node -e "require('fs').writeFileSync('ran-${name}','')"`;
    const { dir, g } = repo({
      protectedBranches: ["main"],
      checkCommand: mark("root-check"),
      testCommand: mark("root-test"),
      parts: [
        { dir: "web", checkCommand: mark("web-check"), lintCommand: mark("web-lint"), testCommand: mark("web-test") },
        { dir: "api", checkCommand: mark("api-check"), testCommand: mark("api-test") },
      ],
    });
    mkdirSync(join(dir, "web"));
    mkdirSync(join(dir, "api"));
    writeFileSync(join(dir, "web", "a.ts"), "1");
    writeFileSync(join(dir, "api", "a.go"), "1");
    writeFileSync(join(dir, ".gitignore"), "ran-*\n");
    g("add", "-A");
    g("commit", "-q", "-m", "base");
    const base = g("rev-parse", "HEAD").toString().trim();
    writeFileSync(join(dir, "web", "a.ts"), "2");
    g("add", "-A");
    // 커밋 전: web 만
    expect(hook("check-before-commit.mjs", bash('git commit -m "web"', dir)).blocked).toBe(false);
    expect(["web/ran-web-check", "api/ran-api-check", "ran-root-check"].map((f) => existsSync(join(dir, f)))).toEqual([true, false, false]);
    g("commit", "-q", "-m", "web");
    const head = g("rev-parse", "HEAD").toString().trim();
    const push = () =>
      spawnSync(process.execPath, [join(__dirname, "..", "files", ".githooks", "pre-push.mjs")], { cwd: dir, input: `refs/heads/feat/x ${head} refs/heads/feat/x ${base}\n`, encoding: "utf8" });
    const r = push();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("(web)");
    expect(["web/ran-web-check", "web/ran-web-lint", "web/ran-web-test"].every((f) => existsSync(join(dir, f)))).toBe(true);
    expect(["api/ran-api-check", "api/ran-api-test", "ran-root-check", "ran-root-test"].some((f) => existsSync(join(dir, f)))).toBe(false);
    // 폴더 밖 코드가 바뀌면 루트도, 폴더 명령이 실패하면 push 를 멈춘다
    writeFileSync(join(dir, "root.ts"), "1");
    writeFileSync(join(dir, ".claude", "kit.json"), JSON.stringify({ checkCommand: mark("root-check"), parts: [{ dir: "web", testCommand: 'node -e "process.exit(3)"' }] }));
    writeFileSync(join(dir, "web", "a.ts"), "3");
    g("add", "-A");
    g("commit", "-q", "-m", "both");
    const head2 = g("rev-parse", "HEAD").toString().trim();
    const r2 = spawnSync(process.execPath, [join(__dirname, "..", "files", ".githooks", "pre-push.mjs")], { cwd: dir, input: `refs/heads/feat/x ${head2} refs/heads/feat/x ${head}\n`, encoding: "utf8" });
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain("web 시험 실패");
    expect(existsSync(join(dir, "ran-root-check"))).toBe(true);
  });

  it("check-sensitive-logging: 민감 값을 로그로 남기는 줄을 막는다", () => {
    const { dir, g } = repo({});
    writeFileSync(join(dir, "ok.ts"), "console.log('saved', user.id)\n");
    g("add", "ok.ts");
    expect(hook("check-sensitive-logging.mjs", bash('git commit -m "x"', dir)).blocked).toBe(false);
    writeFileSync(join(dir, "bad.ts"), "logger.info({ body: req.body })\nconsole.log('pw', user.pass" + "word)\n");
    g("add", "bad.ts");
    const r = hook("check-sensitive-logging.mjs", bash('git commit -m "x"', dir));
    expect(r.blocked).toBe(true);
    expect(r.err).toContain("req.body");
    // 키트 훅 파일 자체는 자기에게 걸리지 않는다
    const { dir: d2, g: g2 } = repo({});
    mkdirSync(join(d2, ".claude", "hooks"), { recursive: true });
    for (const f of ["check-sensitive-logging.mjs", "block-env-print.mjs", "lib.mjs"]) writeFileSync(join(d2, ".claude", "hooks", f), readFileSync(join(HOOKS, f), "utf8"));
    g2("add", ".");
    expect(hook("check-sensitive-logging.mjs", bash('git commit -m "kit"', d2)).blocked).toBe(false);
  });

  it("block-db-write: dbGuard 를 켰을 때만, DB 쓰기 명령을 막는다", () => {
    const off = repo({ dbGuard: false }).dir;
    expect(hook("block-db-write.mjs", bash("npx drizzle-kit push", off)).blocked).toBe(false);
    const on = repo({ dbGuard: true }).dir;
    for (const c of ["npx drizzle-kit push", 'psql "$DATABASE_URL" -c "DELETE FROM users"', "pnpm db:migrate", "npx prisma migrate deploy", "pg_restore -d app dump.sql"]) expect(hook("block-db-write.mjs", bash(c, on)).blocked, c).toBe(true);
    for (const c of ["npx drizzle-kit generate --name add_x", 'psql "$DATABASE_URL" -c "SELECT count(*) FROM users"', "pnpm test", 'git commit -m "DROP old column"']) expect(hook("block-db-write.mjs", bash(c, on)).blocked, c).toBe(false);
  });

  it("pr-merge-gate: 번호 없는 머지·두 개 머지를 막는다", () => {
    const d = repo({}).dir;
    expect(hook("pr-merge-gate.mjs", bash("gh pr merge --squash", d)).blocked).toBe(true);
    expect(hook("pr-merge-gate.mjs", bash("gh pr merge 1 && gh pr merge 2", d)).err).toContain("하나만");
    expect(hook("pr-merge-gate.mjs", bash("gh pr view 3", d)).blocked).toBe(false);
    expect(hook("pr-merge-gate.mjs", bash("gh pr merge 3", repo({ mergeGate: false }).dir)).blocked).toBe(false);
  });
});

void dirname;

describe("이름을 Baton 으로 바꾸기 전에 넣은 키트", () => {
  it("예전 표식(Control Plane 키트)도 키트 파일로 알아보고, Bitbucket DB 묶음도 찾아 새 표식으로 바꿔 넣는다", () => {
    expect(isKitFile("# Control Plane 키트가 넣은 CI.\n")).toBe(true);
    expect(isKitFile("# Baton 키트가 넣은 CI.\n")).toBe(true);
    expect(isKitFile("name: other\n")).toBe(false);
    const old = "pipelines:\n  # --- Control Plane DB 파이프라인 시작 (설명) ---\n  custom:\n    control-plane-db: []\n  # --- Control Plane DB 파이프라인 끝 ---\n";
    expect(bitbucketDbBlock(old)).toContain("control-plane-db");
    const next = bitbucketDbFile(old, `${BB_DB_BEGIN} ---\n  custom: {}\n${BB_DB_END}`)!;
    expect(next).toContain("Baton DB 파이프라인 시작");
    expect(next).not.toContain("Control Plane DB");
  });
});
