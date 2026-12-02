// Module resolution hook for kitty-ownership-probe.mjs: the source tree uses
// extensionless relative imports, which Node's own resolver rejects. Node's
// type stripping then loads the resolved `.ts` file.
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      error?.code === "ERR_MODULE_NOT_FOUND" &&
      /^\.{1,2}\//.test(specifier) &&
      !/\.[cm]?[jt]s$/.test(specifier)
    )
      return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
}
