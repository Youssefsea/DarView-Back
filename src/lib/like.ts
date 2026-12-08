/** Escape LIKE wildcards so user input like '%' or '_' matches literally. */
export const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => '\\' + c);
