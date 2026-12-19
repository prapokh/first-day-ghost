export function errorDetail(error) {
  if (error instanceof Error) {
    const cause = error.cause ? `; cause: ${errorDetail(error.cause)}` : "";
    return `${error.name}: ${error.message}${cause}`;
  }
  return typeof error === "string" ? error : JSON.stringify(error) || String(error);
}
