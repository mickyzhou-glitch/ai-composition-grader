import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { StructureAuditBanner } from "./StructureAuditBanner";

it.each([
  { counts: [1, 2], selected: 1 },
  { counts: [1, 1], selected: 1 },
  { counts: [2, 1], selected: 2 },
  { counts: [1], selected: 1 },
])("结构复核按失败条目数 $counts 展示保留轮次的段落和原因", ({ counts, selected }) => {
  const rounds = counts.map((count, round) => ({
    round, passed: false,
    paragraphs: [{
      paragraph: round + 1, pass: false, elements: [], reason: "",
      failures: Array.from({ length: count }, (_, index) => `意见${round + 1}-${index + 1}`),
    }],
  }));
  render(<StructureAuditBanner audit={{ version: 1, passed: false, repairAttempts: rounds.length - 1, rounds }} />);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent(`第${selected}段：意见${selected}-1`);
  expect(alert).not.toHaveTextContent(`第${3 - selected}段`);
});
