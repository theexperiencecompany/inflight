/** Whose PRs the board treats as "mine". */
export const VIEWER_LOGIN = "aryanranderiya";

export type AuthorFilter = "mine" | "all";

export const AUTHOR_LABEL: Record<AuthorFilter, string> = {
  mine: "Only mine",
  all: "Everyone",
};
