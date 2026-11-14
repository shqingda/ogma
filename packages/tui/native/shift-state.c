// Whether Shift is held, for macOS Terminal.app: it sends the same bytes for
// Enter and Shift+Enter, so Ogma asks the window server when Enter arrives
// (packages/tui/src/terminal/shift-state.ts). A Node-API addon, loaded in
// process: a helper process would take about 30 ms per keystroke. The
// Node-API functions resolve against the running node at load time
// (-undefined dynamic_lookup), so no Node headers are needed to build it.
#include <stdbool.h>
#include <stddef.h>
#include <CoreGraphics/CoreGraphics.h>

typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
extern int napi_create_function(napi_env, const char *, size_t, napi_callback,
                                void *, napi_value *);
extern int napi_set_named_property(napi_env, napi_value, const char *,
                                   napi_value);
extern int napi_get_boolean(napi_env, bool, napi_value *);

static napi_value shift_pressed(napi_env env, napi_callback_info info) {
  (void)info;
  CGEventFlags flags =
      CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState);
  napi_value result = NULL;
  napi_get_boolean(env, (flags & kCGEventFlagMaskShift) != 0, &result);
  return result;
}

napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_value function = NULL;
  if (napi_create_function(env, "shiftPressed", 12, shift_pressed, NULL,
                           &function) == 0)
    napi_set_named_property(env, exports, "shiftPressed", function);
  return exports;
}
