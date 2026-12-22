import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const put = (k: string, v: string) => {
  if (!process.env[k]) process.env[k] = v;
};
// Render 같은 호스팅: 포트는 PORT 로, 바깥 주소는 RENDER_EXTERNAL_URL 로 알려 준다 (직접 적은 API_PORT·API_PUBLIC_URL 이 우선)
if (process.env.PORT) put("API_PORT", process.env.PORT);
if (process.env.RENDER_EXTERNAL_URL) put("API_PUBLIC_URL", process.env.RENDER_EXTERNAL_URL);
put("CP_MIGRATIONS_DIR", join(here, "drizzle"));
put("CP_WEB_DIR", join(here, "web"));
put("CPLANE_BUNDLE_PATH", join(here, "cplane.cjs"));
put("CP_DB_WORKFLOW_PATH", join(here, "docs", "db-pipeline-workflow.yml"));
put("CP_DB_GITLAB_PATH", join(here, "docs", "db-pipeline-gitlab.yml"));
put("CP_DB_AZURE_PATH", join(here, "docs", "db-pipeline-azure.yml"));
put("CP_DB_BITBUCKET_PATH", join(here, "docs", "db-pipeline-bitbucket.yml"));
// 처음 설정 뒤 다시 시작: 묶음은 종료하고, 띄운 쪽(데스크톱 앱·Render)이 다시 띄운다
put("CP_RESTART", "exit");
// 묶을 때 넣은 버전 (앱과 서버가 같은 번호)
declare const __CP_VERSION__: string;
put("CP_VERSION", __CP_VERSION__);
