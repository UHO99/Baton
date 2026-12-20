// Control Plane: 내 티켓을 보고, 고른 티켓을 새 탭의 Claude Code로 시작한다. 동기화·바뀐 파일·제출도 여기서.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, theme, checking, props, closeOverlay, notify, spaces } from "herdr";
import { cplane, config, STATUS, needsLogin, startPlan, findTicketTab } from "./cp.js";

export default class ControlPlane extends View {
  init(_props, cx) {
    this.rows = [];
    this.all = false;
    this.sel = null; // 고른 티켓 키
    this.busy = "";
    this.err = "";
    this.out = "";
    this.login = false; // 로그인 화면
    this.who = "";
    this.msg = InputState.new({ placeholder: "제출 설명 (무엇을 바꿨는지)" });
    this.api = InputState.new({ placeholder: "http://localhost:4310" });
    this.as = InputState.new({ placeholder: "demo-planner" });
    this.msg.on("change", (_e, cx) => cx.notify());
    this.handle = cx.focus_handle();
    if (checking()) return; // herdr-app check 중에는 CLI를 부르지 않는다
    cx.spawn(async (cx) => {
      const c = await config();
      this.api.set_value(c.apiUrl);
      this.apiDefault = c.apiUrl;
      await this.load(cx);
    });
  }

  async task(cx, label, fn) {
    this.busy = label; this.err = ""; cx.notify();
    try { await fn(); }
    catch (e) {
      this.err = e.message;
      if (needsLogin(e)) this.login = true;
    }
    this.busy = ""; cx.notify();
  }

  load(cx) {
    return this.task(cx, "불러오는 중…", async () => {
      const me = await cplane(["whoami", "--json"]);
      this.who = me.data?.user ? `${me.data.user.name} (@${me.data.user.login})${(await config()).demo ? " · 데모 서버(가짜 GitHub)" : ""}` : "";
      this.rows = (await cplane(["tickets", "--json", ...(this.all ? ["--all"] : [])])).data;
      this.login = false;
    });
  }

  act(kind, t) {
    return (_e, cx) => cx.spawn(async (cx) => {
      if (kind === "start") {
        const open = findTicketTab(spaces(), t.key);
        if (open) {
          // 같은 티켓은 탭 하나에서만: 새로 띄우지 않고 그 탭으로 간다
          run("space.select", { id: open.space.id });
          run("tab.select", { id: open.tab.id });
          const o = props()?.overlay;
          if (o) closeOverlay(o);
          return;
        }
        await this.task(cx, `${t.key} 작업 폴더 준비 중…`, async () => {
          const plan = await startPlan(t.key);
          run("tab.new", plan.tab);
          notify({ title: `${t.key} 작업 시작`, body: plan.notice || plan.tab.folder, timeout: 5000 });
          const o = props()?.overlay;
          if (o) closeOverlay(o);
        });
      } else if (kind === "sync") {
        await this.task(cx, `${t.key} 동기화 중…`, async () => { this.out = (await cplane(["sync", t.key])).out; });
      } else if (kind === "changes") {
        await this.task(cx, "바뀐 파일 확인 중…", async () => { this.out = (await cplane(["changes", t.key])).out; });
      } else if (kind === "show") {
        await this.task(cx, "불러오는 중…", async () => { this.out = (await cplane(["show", t.key])).out; });
      } else if (kind === "submit") {
        const m = this.msg.value().trim();
        if (!m) { this.err = "제출 설명을 적어 주세요"; cx.notify(); return; }
        await this.task(cx, `${t.key} 제출 중…`, async () => {
          this.out = (await cplane(["submit", t.key, "-m", m])).out;
          this.msg.set_value("");
          await this.load(cx);
        });
      }
    });
  }

  doLogin(cx) {
    cx.spawn(async (cx) => {
      const api = (this.api.value() || this.apiDefault || "").trim();
      const as = this.as.value().trim();
      await this.task(cx, "로그인 중… (GitHub 모드면 브라우저에서 마치세요)", async () => {
        const r = await cplane(["login", "--api", api, ...(as ? ["--as", as] : [])], 300000);
        this.out = r.out;
      });
      if (!this.err) await this.load(cx);
    });
  }

  render(cx) {
    const t = theme();
    const btn = (id, text, primary, action, disabled) => h_flex().id(id).h(26).px(10).items_center().rounded(7)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).cursor_pointer()
      .when(Boolean(disabled), (el) => el.opacity(0.5))
      .hover((s) => s.opacity(0.88)).on_click(disabled ? () => {} : action).child(text);
    const field = (state) => Input.new(state).h(30).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground);

    const header = v_flex().gap(6).pb(8)
      .child(h_flex().items_center().gap(6)
        .child(div().flex_1().truncate().text_size(14.5).font_semibold().child(this.all ? "Control Plane · 전체" : "Control Plane · 내 티켓"))
        .child(btn("cp-all", this.all ? "내 티켓" : "전체", false, (_e, cx) => { this.all = !this.all; cx.spawn((cx) => this.load(cx)); }))
        .child(btn("cp-refresh", "새로 고침", false, (_e, cx) => cx.spawn((cx) => this.load(cx)))))
      .when(Boolean(this.who), (el) => el.child(div().text_size(11).text_color(t.dim).child(this.who)));

    const status = v_flex().gap(4)
      .when(Boolean(this.busy), (el) => el.child(h_flex().gap(6).text_size(12).text_color(t.muted)
        .child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)).child(this.busy)))
      .when(Boolean(this.err), (el) => el.child(div().text_size(12).text_color(t.blocked).child(`⚠ ${this.err}`)));

    if (this.login) {
      return v_flex().id("cp-root").track_focus(this.handle).min_h(0).p(16).bg(t.popover).text_color(t.foreground).gap(8)
        .when(Boolean(props()?.overlay), (el) => el.w_full()).when(!props()?.overlay, (el) => el.size_full())
        .child(header)
        .child(div().text_size(12.5).child("cplane 로그인이 필요합니다. 서버 주소를 확인하고 로그인하세요."))
        .child(div().text_size(11.5).text_color(t.dim).child("서버 주소"))
        .child(field(this.api))
        .child(div().text_size(11.5).text_color(t.dim).child("개발 모드 서버만: 사용할 아이디 (예: demo-planner). GitHub 모드면 비워 두세요."))
        .child(field(this.as))
        .child(h_flex().gap(8).pt(6).child(btn("cp-login", "로그인", true, (_e, cx) => this.doLogin(cx), this.busy)))
        .child(status);
    }

    const list = v_flex().gap(2).children(this.rows.map((r) => {
      const open = this.sel === r.key;
      const row = h_flex().id(`cp-${r.key}`).gap(8).px(8).py(5).rounded(6).items_center().cursor_pointer()
        .bg(open ? t.selected : t.popover).hover((s) => s.bg(open ? t.selected : t.hover))
        .on_click((_e, cx) => { this.sel = open ? null : r.key; this.out = ""; this.err = ""; cx.notify(); })
        .child(div().w(52).text_size(12).font_semibold().child(r.key))
        .child(div().w(46).text_size(11).text_color(r.status === "in_progress" ? t.working : r.status === "review" ? t.done : t.muted).child(STATUS[r.status] ?? r.status))
        .child(div().flex_1().truncate().text_size(12.5).child(r.title))
        .when(!r.branch, (el) => el.child(div().text_size(10.5).text_color(t.dim).child("브랜치 없음")))
        .when(Boolean(findTicketTab(spaces(), r.key)), (el) => el.child(div().text_size(10.5).text_color(t.accent).child("탭 열림")));
      if (!open) return row;
      const noBranch = !r.branch;
      return v_flex().gap(6).child(row).child(v_flex().gap(8).pl(8).pr(4).pb(8)
        .when(noBranch, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("draft 브랜치가 있어야 작업할 수 있습니다. 웹 화면의 티켓 상세에서 만드세요.")))
        .child(h_flex().gap(6).flex_wrap()
          .child(btn(`cp-start-${r.key}`, findTicketTab(spaces(), r.key) ? "열린 탭으로 가기" : "Claude로 작업 시작", true, this.act("start", r), noBranch || this.busy))
          .child(btn(`cp-sync-${r.key}`, "동기화", false, this.act("sync", r), noBranch || this.busy))
          .child(btn(`cp-chg-${r.key}`, "바뀐 파일", false, this.act("changes", r), noBranch || this.busy))
          .child(btn(`cp-show-${r.key}`, "상세", false, this.act("show", r), this.busy)))
        .when(!noBranch, (el) => el.child(h_flex().gap(6).items_center()
          .child(div().flex_1().child(field(this.msg)))
          .child(btn(`cp-submit-${r.key}`, "제출", false, this.act("submit", r), this.busy || !this.msg.value().trim())))));
    }));

    const root = v_flex().id("cp-root").track_focus(this.handle).min_h(0).p(16).bg(t.popover).text_color(t.foreground).gap(6);
    // 명령 팔레트로 열면 떠 있는 창: 크기를 정해 준다. 패널로 붙이면 자리를 채운다.
    return (props()?.overlay ? root.w_full().h(480) : root.size_full())
      .child(header)
      .child(status)
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().child(
        this.rows.length || this.busy ? list
          : div().text_size(12.5).text_color(t.muted).child(this.all ? "티켓이 없습니다." : "나에게 할당된 티켓이 없습니다. '전체'를 눌러 보세요.")))
      .when(Boolean(this.out), (el) => el.child(div().max_h(180).overflow_y_scrollbar().p(8).rounded(7).bg(t.background)
        .text_size(11.5).font_family("monospace").child(this.out)));
  }
}
