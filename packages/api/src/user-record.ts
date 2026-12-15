/** The user record owns identity and the connection's lifecycle mark. */
export function usersTableName(): string {
  return process.env["USERS_TABLE"] ?? "petroglyph-users-default";
}
