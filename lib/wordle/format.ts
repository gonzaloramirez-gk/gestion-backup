/** victoria.ledesma@grupokelsoft.com -> "victoria ledesma" */
export function formatPlayerName(email: string): string {
  return email
    .split("@")[0]
    .replace(/\./g, " ")
    .trim()
}
