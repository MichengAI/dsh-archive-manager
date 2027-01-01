import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createOrganizerPanel,
  organizerZh,
  organizerEn,
  organizerRu,
  organizerJa,
  organizerEs,
  organizerFr,
  organizerDe,
  organizerPt,
} from "../src/archive-organizer-ui.ts";
const Panel = createOrganizerPanel(React);
const props = { t: key => organizerZh[key] ?? key, ready: true, busy: false, days: 30, count: 0, undoCount: 0 };
test("已归档页没有空闲置整理框或重复的收藏筛选", () => {
  const html = renderToStaticMarkup(React.createElement(Panel, { ...props, archived: true }));
  assert.doesNotMatch(html, /class="dsham_organizer"|只看收藏/);
});
test("失败计数与重试按钮一致，不再显示恒为零的未处理", () => {
  const t = (key, values) => {
    let text = organizerZh[key] ?? key;
    if (values) for (const [name, value] of Object.entries(values)) text = text.replaceAll(`{${name}}`, String(value));
    return text;
  };
  const tree = Panel({ ...props, t, archived: false, result: { kind: "archive", succeeded: ["a"], skipped: [], failures: [{ sessionId: "b", message: "失败" }, { sessionId: "c", message: "失败" }], remaining: ["b", "c"] } });
  const children = React.Children.toArray(tree.props.children);
  const feedback = children.find(child => child.props?.className === "dsham_batchFeedback");
  const text = (node) => node == null || typeof node === "boolean" ? "" : typeof node === "string" || typeof node === "number" ? String(node) : [node.props?.children].flat().map(text).join("");
  const html = text(feedback);
  assert.match(html, /失败 2/);
  assert.match(html, /重试剩余 2/);
  assert.doesNotMatch(html, /未处理/);
});
test("删除结果独立于闲置整理区域并保留失败重试", () => {
  const tree = Panel({ ...props, archived: false, result: { kind: "delete", succeeded: [], skipped: [], failures: [{ sessionId: "a", message: "失败" }], remaining: ["a"] } });
  const children = React.Children.toArray(tree.props.children);
  const feedback = children.find(child => child.props?.className === "dsham_batchFeedback");
  assert.ok(feedback, "操作结果应为独立区域");
  const text = (node) => node == null || typeof node === "boolean" ? "" : typeof node === "string" || typeof node === "number" ? String(node) : [node.props?.children].flat().map(text).join("");
  const html = text(feedback);
  assert.match(html, /删除结果/);
  assert.match(html, /重试剩余/);
  assert.doesNotMatch(html, /闲置天数|预览闲置归档/);
});

test("OrganizerPanel: 发现无主孤儿会话时展示清理卡片并覆盖子代理与侧边对话", () => {
  let cleaned = 0;
  const t = (key, values) => {
    let text = organizerZh[key] ?? key;
    if (values) for (const [name, value] of Object.entries(values)) text = text.replaceAll(`{${name}}`, String(value));
    return text;
  };
  const html = renderToStaticMarkup(React.createElement(Panel, {
    ...props,
    t,
    archived: true,
    orphanCount: 3,
    orphanSizeBytes: 2048,
    onCleanOrphans: () => { cleaned++; }
  }));
  assert.match(html, /发现 3 个无主孤儿会话/);
  assert.match(html, /子代理或侧边对话/);
  assert.match(html, /清理全部孤儿/);
  assert.match(html, /2.0 KB/);
});

test("OrganizerPanel: 8 种语言的孤儿清理文案均涵盖侧边对话且不狭义限定为子代理", () => {
  const locales = [
    ["zh", organizerZh, /子代理或侧边对话/, /会话/],
    ["en", organizerEn, /subagents or side chats/i, /sessions/i],
    ["ru", organizerRu, /подагенты и боковые чаты/i, /сессий/i],
    ["ja", organizerJa, /サブエージェントやサイドチャット/, /セッション/],
    ["es", organizerEs, /subagentes o chats laterales/i, /sesiones/i],
    ["fr", organizerFr, /sous-agents ou discussions latérales/i, /sessions/i],
    ["de", organizerDe, /Subagenten oder Side-Chats/i, /Sitzungen/i],
    ["pt", organizerPt, /subagentes ou chats laterais/i, /sessões/i],
  ];
  for (const [name, dict, descPattern, sessionPattern] of locales) {
    assert.match(dict["organizer.orphanTitle"], sessionPattern, `${name} orphanTitle 应泛化为会话`);
    assert.match(dict["organizer.orphanTitle"], /\{n\}/, `${name} orphanTitle 必须保留 {n} 占位符`);
    assert.match(dict["organizer.orphanDesc"], descPattern, `${name} orphanDesc 应涵盖子代理和侧边对话`);
    assert.match(dict["organizer.orphanDesc"], /\{size\}/, `${name} orphanDesc 必须保留 {size} 占位符`);
    assert.match(dict["organizer.orphanCleanSuccess"], sessionPattern, `${name} orphanCleanSuccess 应泛化为会话`);
    assert.match(dict["organizer.orphanCleanSuccess"], /\{n\}/, `${name} orphanCleanSuccess 必须保留 {n} 占位符`);
    assert.doesNotMatch(dict["organizer.cleanOrphans"], /サブエージェント/, `${name} cleanOrphans 不应写死子代理`);
  }
});

test("OrganizerPanel: 展示已删除工作区残留卡片，区分失效目录与仍在本地并触发清理回调", () => {
  const t = (key, values) => {
    let text = organizerZh[key] ?? key;
    if (values) for (const [name, value] of Object.entries(values)) text = text.replaceAll(`{${name}}`, String(value));
    return text;
  };
  const missingItem = {
    cwd: "D:\\deleted-missing",
    title: "deleted-missing",
    directoryExists: false,
    unarchivedCount: 1,
    archivedCount: 1,
    hiddenCount: 2,
    totalCount: 4,
    hasActive: false,
    totalSizeBytes: 4096,
  };
  const presentItem = {
    cwd: "D:\\deleted-present",
    title: "deleted-present",
    directoryExists: true,
    unarchivedCount: 2,
    archivedCount: 0,
    hiddenCount: 0,
    totalCount: 2,
    hasActive: true,
    totalSizeBytes: 1024,
  };
  const clickedSingle = [];
  const clickedMissing = [];
  const panelElementProps = {
    ...props,
    t,
    archived: true,
    deletedWorkspaces: {
      count: 2,
      totalSessions: 6,
      totalSizeBytes: 5120,
      items: [missingItem, presentItem],
    },
    onCleanDeletedWorkspace: (item) => clickedSingle.push(item.cwd),
    onCleanMissingDeletedWorkspaces: (items) => clickedMissing.push(items.map(i => i.cwd)),
  };
  const html = renderToStaticMarkup(React.createElement(Panel, panelElementProps));
  assert.match(html, /data-dsham-deleted-workspaces="true"/);
  assert.match(html, /发现 2 个未关联工作区的目录残留（共 6 条会话 · 约 5.0 KB）/);
  assert.match(html, /原目录已不存在/);
  assert.match(html, /原目录仍在本地/);
  assert.match(html, /有会话运行中/);
  assert.match(html, /未归档 1 · 已归档 1 · 隐藏占位\/子代理\/侧边对话 2 · 约 4.0 KB/);
  assert.match(html, /清理已失效目录的残留（1）/);

  const HookPanel = createOrganizerPanel({ ...React, useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}] });
  const rootTree = HookPanel(panelElementProps);
  const expand = (node) => {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(expand);
    if (typeof node.type === "function") return expand(node.type(node.props));
    return [node, ...expand(node.props?.children)];
  };
  const buttons = expand(rootTree).filter(node => node.type === "button");
  const cleanMissingBtn = buttons.find(btn => String(btn.props.children).includes("清理已失效目录的残留"));
  assert.ok(cleanMissingBtn && !cleanMissingBtn.props.disabled);
  cleanMissingBtn.props.onClick();
  assert.deepEqual(clickedMissing, [["D:\\deleted-missing"]]);

  const cleanRowBtns = buttons.filter(btn => btn.props.children === "清理残留");
  assert.equal(cleanRowBtns.length, 2);
  assert.equal(Boolean(cleanRowBtns[0].props.disabled), false);
  assert.equal(Boolean(cleanRowBtns[1].props.disabled), true, "含活跃会话的行必须禁用清理");
  cleanRowBtns[0].props.onClick();
  assert.deepEqual(clickedSingle, ["D:\\deleted-missing"]);

  // 全部目录都在本地时，不应出现一键批量清理失效目录按钮
  const onlyPresentHtml = renderToStaticMarkup(React.createElement(Panel, {
    ...props,
    t,
    archived: true,
    deletedWorkspaces: {
      count: 1,
      totalSessions: 2,
      totalSizeBytes: 1024,
      items: [{ ...presentItem, hasActive: false }],
    },
    onCleanDeletedWorkspace: () => {},
    onCleanMissingDeletedWorkspaces: () => {},
  }));
  assert.doesNotMatch(onlyPresentHtml, /清理已失效目录的残留/);
});
