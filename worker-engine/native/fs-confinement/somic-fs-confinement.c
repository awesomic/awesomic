#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define SOMIC_FS_CONFINEMENT_VERSION "somic-fs-confinement-v1"
#define SOMIC_FS_CONFINEMENT_ERROR "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE"
#define SOMIC_MINIMUM_LANDLOCK_ABI 3
#define SOMIC_MAX_RUNTIME_ROOTS 16
#define SOMIC_MAX_AUTH_ROOTS 8
#define SOMIC_SELF_PROC_ROOTS 3
#define SOMIC_RUNTIME_DEVICE_ROOTS 2
#define SOMIC_MAX_ROOTS \
    (3 + SOMIC_MAX_RUNTIME_ROOTS + SOMIC_MAX_AUTH_ROOTS + SOMIC_SELF_PROC_ROOTS + SOMIC_RUNTIME_DEVICE_ROOTS)

#define POLICY_AGENT "agent_project_and_context_v1"
#define POLICY_TASK "agent_task_v1"
#define POLICY_APP "app_project_only_v1"
#define POLICY_APP_TASK "app_task_only_v1"

extern char **environ;

static const uint64_t handled_access_fs =
    LANDLOCK_ACCESS_FS_EXECUTE |
    LANDLOCK_ACCESS_FS_WRITE_FILE |
    LANDLOCK_ACCESS_FS_READ_FILE |
    LANDLOCK_ACCESS_FS_READ_DIR |
    LANDLOCK_ACCESS_FS_REMOVE_DIR |
    LANDLOCK_ACCESS_FS_REMOVE_FILE |
    LANDLOCK_ACCESS_FS_MAKE_CHAR |
    LANDLOCK_ACCESS_FS_MAKE_DIR |
    LANDLOCK_ACCESS_FS_MAKE_REG |
    LANDLOCK_ACCESS_FS_MAKE_SOCK |
    LANDLOCK_ACCESS_FS_MAKE_FIFO |
    LANDLOCK_ACCESS_FS_MAKE_BLOCK |
    LANDLOCK_ACCESS_FS_MAKE_SYM |
    LANDLOCK_ACCESS_FS_REFER |
    LANDLOCK_ACCESS_FS_TRUNCATE;

static const uint64_t mutable_access_fs =
    LANDLOCK_ACCESS_FS_EXECUTE |
    LANDLOCK_ACCESS_FS_WRITE_FILE |
    LANDLOCK_ACCESS_FS_READ_FILE |
    LANDLOCK_ACCESS_FS_READ_DIR |
    LANDLOCK_ACCESS_FS_REMOVE_DIR |
    LANDLOCK_ACCESS_FS_REMOVE_FILE |
    LANDLOCK_ACCESS_FS_MAKE_CHAR |
    LANDLOCK_ACCESS_FS_MAKE_DIR |
    LANDLOCK_ACCESS_FS_MAKE_REG |
    LANDLOCK_ACCESS_FS_MAKE_SOCK |
    LANDLOCK_ACCESS_FS_MAKE_FIFO |
    LANDLOCK_ACCESS_FS_MAKE_BLOCK |
    LANDLOCK_ACCESS_FS_MAKE_SYM |
    LANDLOCK_ACCESS_FS_REFER |
    LANDLOCK_ACCESS_FS_TRUNCATE;

static const uint64_t read_execute_access_fs =
    LANDLOCK_ACCESS_FS_EXECUTE |
    LANDLOCK_ACCESS_FS_READ_FILE |
    LANDLOCK_ACCESS_FS_READ_DIR;

static const uint64_t read_access_fs =
    LANDLOCK_ACCESS_FS_READ_FILE |
    LANDLOCK_ACCESS_FS_READ_DIR;

static const uint64_t writable_runtime_device_access_fs =
    LANDLOCK_ACCESS_FS_WRITE_FILE |
    LANDLOCK_ACCESS_FS_READ_FILE;

static const uint64_t readable_runtime_device_access_fs =
    LANDLOCK_ACCESS_FS_READ_FILE;

struct policy_root {
    const char *path;
    uint64_t allowed_access;
    int fd;
    int is_mutable;
};

struct parsed_options {
    const char *policy;
    const char *project_root;
    const char *task_root;
    const char *context_root;
    const char *temporary_root;
    const char *runtime_roots[SOMIC_MAX_RUNTIME_ROOTS];
    size_t runtime_root_count;
    const char *auth_roots[SOMIC_MAX_AUTH_ROOTS];
    size_t auth_root_count;
    int command_index;
};

static int landlock_create_ruleset_syscall(
    const struct landlock_ruleset_attr *attr,
    size_t size,
    uint32_t flags
) {
    return (int)syscall(SYS_landlock_create_ruleset, attr, size, flags);
}

static int landlock_add_rule_syscall(
    int ruleset_fd,
    enum landlock_rule_type rule_type,
    const void *rule_attr,
    uint32_t flags
) {
    return (int)syscall(SYS_landlock_add_rule, ruleset_fd, rule_type, rule_attr, flags);
}

static int landlock_restrict_self_syscall(int ruleset_fd, uint32_t flags) {
    return (int)syscall(SYS_landlock_restrict_self, ruleset_fd, flags);
}

static int fail_message(const char *message) {
    fprintf(stderr, "%s: %s\n", SOMIC_FS_CONFINEMENT_ERROR, message);
    return 70;
}

static int fail_errno(const char *message) {
    fprintf(stderr, "%s: %s: %s\n", SOMIC_FS_CONFINEMENT_ERROR, message, strerror(errno));
    return 70;
}

static int is_canonical_absolute_root(const char *path) {
    const char *component;

    if (path == NULL || path[0] != '/' || path[1] == '\0') {
        return 0;
    }
    if (path[strlen(path) - 1] == '/' || strstr(path, "//") != NULL) {
        return 0;
    }

    component = path + 1;
    while (*component != '\0') {
        const char *separator = strchr(component, '/');
        size_t length = separator == NULL ? strlen(component) : (size_t)(separator - component);
        if (
            length == 0 ||
            (length == 1 && component[0] == '.') ||
            (length == 2 && component[0] == '.' && component[1] == '.')
        ) {
            return 0;
        }
        if (separator == NULL) {
            break;
        }
        component = separator + 1;
    }
    return 1;
}

static int paths_overlap(const char *left, const char *right) {
    size_t left_length = strlen(left);
    size_t right_length = strlen(right);

    if (strcmp(left, right) == 0) {
        return 1;
    }
    if (left_length < right_length && strncmp(left, right, left_length) == 0 && right[left_length] == '/') {
        return 1;
    }
    if (right_length < left_length && strncmp(right, left, right_length) == 0 && left[right_length] == '/') {
        return 1;
    }
    return 0;
}

static int parse_options(int argc, char **argv, struct parsed_options *options) {
    int index;

    memset(options, 0, sizeof(*options));
    options->command_index = -1;

    for (index = 1; index < argc; index += 1) {
        const char *flag = argv[index];
        if (strcmp(flag, "--") == 0) {
            options->command_index = index + 1;
            break;
        }
        if (index + 1 >= argc) {
            return fail_message("missing option value");
        }

        if (strcmp(flag, "--policy") == 0) {
            if (options->policy != NULL) {
                return fail_message("duplicate --policy");
            }
            options->policy = argv[++index];
        } else if (strcmp(flag, "--project-root") == 0) {
            if (options->project_root != NULL) {
                return fail_message("duplicate --project-root");
            }
            options->project_root = argv[++index];
        } else if (strcmp(flag, "--workspace-root") == 0) {
            if (options->task_root != NULL) {
                return fail_message("duplicate --workspace-root");
            }
            options->task_root = argv[++index];
        } else if (strcmp(flag, "--context-root") == 0) {
            if (options->context_root != NULL) {
                return fail_message("duplicate --context-root");
            }
            options->context_root = argv[++index];
        } else if (strcmp(flag, "--temporary-root") == 0) {
            if (options->temporary_root != NULL) {
                return fail_message("duplicate --temporary-root");
            }
            options->temporary_root = argv[++index];
        } else if (strcmp(flag, "--runtime-read-exec-root") == 0) {
            if (options->runtime_root_count >= SOMIC_MAX_RUNTIME_ROOTS) {
                return fail_message("too many runtime roots");
            }
            options->runtime_roots[options->runtime_root_count++] = argv[++index];
        } else if (strcmp(flag, "--auth-read-root") == 0) {
            if (options->auth_root_count >= SOMIC_MAX_AUTH_ROOTS) {
                return fail_message("too many auth roots");
            }
            options->auth_roots[options->auth_root_count++] = argv[++index];
        } else {
            return fail_message("unknown option");
        }
    }

    if (options->command_index < 0 || options->command_index >= argc) {
        return fail_message("missing target command");
    }
    if (options->policy == NULL || options->temporary_root == NULL) {
        return fail_message("missing required policy root");
    }
    if (strcmp(options->policy, POLICY_AGENT) == 0) {
        if (options->project_root == NULL || options->task_root != NULL || options->context_root == NULL) {
            return fail_message("agent policy requires --context-root");
        }
    } else if (strcmp(options->policy, POLICY_TASK) == 0 || strcmp(options->policy, POLICY_APP_TASK) == 0) {
        if (options->task_root == NULL || options->project_root != NULL || options->context_root != NULL) {
            return fail_message("task policy requires --workspace-root only");
        }
    } else if (strcmp(options->policy, POLICY_APP) == 0) {
        if (options->project_root == NULL || options->task_root != NULL || options->context_root != NULL) {
            return fail_message("app policy forbids --context-root");
        }
    } else {
        return fail_message("unknown policy");
    }
    if ((strcmp(options->policy, POLICY_APP) == 0 || strcmp(options->policy, POLICY_APP_TASK) == 0) &&
        options->auth_root_count != 0) {
        return fail_message("app policy forbids --auth-read-root");
    }

    return 0;
}

static int append_root(
    struct policy_root *roots,
    size_t *root_count,
    const char *path,
    uint64_t allowed_access,
    int is_mutable
) {
    size_t index;

    if (!is_canonical_absolute_root(path)) {
        return fail_message("policy root is not a canonical absolute non-root path");
    }
    if (*root_count >= SOMIC_MAX_ROOTS) {
        return fail_message("too many policy roots");
    }
    for (index = 0; index < *root_count; index += 1) {
        if (paths_overlap(roots[index].path, path)) {
            if (roots[index].is_mutable || is_mutable) {
                return fail_message("mutable and read roots must be pairwise disjoint");
            }
            return fail_message("read roots must be pairwise disjoint");
        }
    }

    roots[*root_count].path = path;
    roots[*root_count].allowed_access = allowed_access;
    roots[*root_count].fd = -1;
    roots[*root_count].is_mutable = is_mutable;
    *root_count += 1;
    return 0;
}

static int append_runtime_device_root(
    struct policy_root *roots,
    size_t *root_count,
    const char *path
) {
    size_t index;
    uint64_t allowed_access;

    if (strcmp(path, "/dev/null") == 0) {
        allowed_access = writable_runtime_device_access_fs;
    } else if (strcmp(path, "/dev/urandom") == 0) {
        allowed_access = readable_runtime_device_access_fs;
    } else {
        return fail_message("unknown runtime device root");
    }
    if (*root_count >= SOMIC_MAX_ROOTS) {
        return fail_message("too many policy roots");
    }
    for (index = 0; index < *root_count; index += 1) {
        if (paths_overlap(roots[index].path, path) && roots[index].is_mutable) {
            return fail_message("runtime device must not overlap a mutable root");
        }
    }

    roots[*root_count].path = path;
    roots[*root_count].allowed_access = allowed_access;
    roots[*root_count].fd = -1;
    roots[*root_count].is_mutable = 0;
    *root_count += 1;
    return 0;
}

static int build_roots(
    const struct parsed_options *options,
    struct policy_root *roots,
    size_t *root_count,
    char self_proc_paths[SOMIC_SELF_PROC_ROOTS][PATH_MAX]
) {
    static const char *self_proc_files[SOMIC_SELF_PROC_ROOTS] = {"stat", "statm", "cgroup"};
    size_t index;
    int result;

    *root_count = 0;
    result = append_root(
        roots,
        root_count,
        options->task_root != NULL ? options->task_root : options->project_root,
        mutable_access_fs,
        1
    );
    if (result != 0) return result;
    if (options->context_root != NULL) {
        /*
         * Cross-directory link/rename needs REFER on both sides. Keep ordinary
         * context CRUD and same-directory rename, but never let a context inode
         * acquire a project-visible alias that an app_project_only_v1 child can
         * read later. Project and temporary roots retain REFER for normal build
         * workflows; the context root is the confidentiality boundary.
         */
        result = append_root(
            roots,
            root_count,
            options->context_root,
            mutable_access_fs & ~((uint64_t)LANDLOCK_ACCESS_FS_REFER),
            1
        );
        if (result != 0) return result;
    }
    result = append_root(roots, root_count, options->temporary_root, mutable_access_fs, 1);
    if (result != 0) return result;

    for (index = 0; index < options->runtime_root_count; index += 1) {
        result = append_root(roots, root_count, options->runtime_roots[index], read_execute_access_fs, 0);
        if (result != 0) return result;
    }
    result = append_runtime_device_root(roots, root_count, "/dev/null");
    if (result != 0) return result;
    result = append_runtime_device_root(roots, root_count, "/dev/urandom");
    if (result != 0) return result;
    for (index = 0; index < SOMIC_SELF_PROC_ROOTS; index += 1) {
        int length = snprintf(
            self_proc_paths[index],
            PATH_MAX,
            "/proc/%ld/%s",
            (long)getpid(),
            self_proc_files[index]
        );
        if (length < 0 || length >= PATH_MAX) {
            return fail_message("failed to build confined process metadata path");
        }
        result = append_root(roots, root_count, self_proc_paths[index], read_access_fs, 0);
        if (result != 0) return result;
    }
    for (index = 0; index < options->auth_root_count; index += 1) {
        result = append_root(roots, root_count, options->auth_roots[index], read_access_fs, 0);
        if (result != 0) return result;
    }
    return 0;
}

static int open_root_nofollow(const char *path) {
    int current_fd;
    const char *component;

    current_fd = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (current_fd < 0) {
        return -1;
    }

    component = path + 1;
    while (*component != '\0') {
        const char *separator = strchr(component, '/');
        size_t length = separator == NULL ? strlen(component) : (size_t)(separator - component);
        char name[NAME_MAX + 1];
        int next_fd;

        if (length == 0 || length > NAME_MAX) {
            close(current_fd);
            errno = ENAMETOOLONG;
            return -1;
        }
        memcpy(name, component, length);
        name[length] = '\0';

        next_fd = openat(
            current_fd,
            name,
            O_PATH | O_CLOEXEC | O_NOFOLLOW | (separator == NULL ? 0 : O_DIRECTORY)
        );
        if (next_fd < 0) {
            close(current_fd);
            return -1;
        }
        close(current_fd);
        current_fd = next_fd;

        if (separator == NULL) {
            break;
        }
        component = separator + 1;
    }
    return current_fd;
}

static void close_roots(struct policy_root *roots, size_t root_count) {
    size_t index;
    for (index = 0; index < root_count; index += 1) {
        if (roots[index].fd >= 0) {
            close(roots[index].fd);
            roots[index].fd = -1;
        }
    }
}

static int open_roots(struct policy_root *roots, size_t root_count) {
    size_t index;
    for (index = 0; index < root_count; index += 1) {
        struct stat metadata;
        roots[index].fd = open_root_nofollow(roots[index].path);
        if (roots[index].fd < 0) {
            close_roots(roots, root_count);
            return fail_errno("failed to open policy root without symlinks");
        }
        if (fstat(roots[index].fd, &metadata) != 0) {
            close_roots(roots, root_count);
            return fail_errno("failed to inspect policy root");
        }
        if (
            !S_ISDIR(metadata.st_mode) &&
            !S_ISREG(metadata.st_mode) &&
            !(S_ISCHR(metadata.st_mode) &&
              (strcmp(roots[index].path, "/dev/null") == 0 ||
               strcmp(roots[index].path, "/dev/urandom") == 0))
        ) {
            close_roots(roots, root_count);
            errno = EINVAL;
            return fail_errno("policy root must be a directory, regular file, or approved runtime device");
        }
        if (roots[index].is_mutable && !S_ISDIR(metadata.st_mode)) {
            close_roots(roots, root_count);
            errno = EINVAL;
            return fail_errno("mutable policy root must be a directory");
        }
        if (!S_ISDIR(metadata.st_mode)) {
            roots[index].allowed_access &= ~((uint64_t)LANDLOCK_ACCESS_FS_READ_DIR);
        }
    }
    return 0;
}

static int resolve_executable(const char *command, char resolved[PATH_MAX]) {
    const char *path_value;
    char *path_copy;
    char *save_pointer = NULL;
    char *entry;

    if (strchr(command, '/') != NULL) {
        if (realpath(command, resolved) == NULL || access(resolved, X_OK) != 0) {
            return -1;
        }
        return 0;
    }

    path_value = getenv("PATH");
    if (path_value == NULL || path_value[0] == '\0') {
        errno = ENOENT;
        return -1;
    }
    path_copy = strdup(path_value);
    if (path_copy == NULL) {
        return -1;
    }

    for (entry = strtok_r(path_copy, ":", &save_pointer); entry != NULL; entry = strtok_r(NULL, ":", &save_pointer)) {
        char candidate[PATH_MAX];
        int length;
        if (entry[0] == '\0' || entry[0] != '/') {
            continue;
        }
        length = snprintf(candidate, sizeof(candidate), "%s/%s", entry, command);
        if (length < 0 || (size_t)length >= sizeof(candidate)) {
            continue;
        }
        if (access(candidate, X_OK) == 0 && realpath(candidate, resolved) != NULL) {
            free(path_copy);
            return 0;
        }
    }

    free(path_copy);
    errno = ENOENT;
    return -1;
}

static int require_landlock_abi(void) {
    int abi = landlock_create_ruleset_syscall(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
#ifdef SOMIC_FS_CONFINEMENT_TESTING
    const char *forced_abi = getenv("SOMIC_TEST_LANDLOCK_ABI");
    if (forced_abi != NULL && forced_abi[0] != '\0') {
        char *end = NULL;
        long parsed = strtol(forced_abi, &end, 10);
        if (end == forced_abi || *end != '\0' || parsed < 0 || parsed > INT_MAX) {
            errno = EINVAL;
            return -1;
        }
        abi = (int)parsed;
    }
#endif
    if (abi < SOMIC_MINIMUM_LANDLOCK_ABI) {
        if (abi >= 0) errno = EOPNOTSUPP;
        return -1;
    }
    return abi;
}

static int install_policy(struct policy_root *roots, size_t root_count) {
    struct landlock_ruleset_attr ruleset_attr = {
        .handled_access_fs = handled_access_fs,
    };
    int ruleset_fd;
    size_t index;

    if (require_landlock_abi() < 0) {
        return fail_errno("Landlock ABI 3 or newer is required");
    }

    ruleset_fd = landlock_create_ruleset_syscall(&ruleset_attr, sizeof(ruleset_attr), 0);
    if (ruleset_fd < 0) {
        return fail_errno("failed to create Landlock ruleset");
    }

    for (index = 0; index < root_count; index += 1) {
        struct landlock_path_beneath_attr path_beneath = {
            .allowed_access = roots[index].allowed_access,
            .parent_fd = roots[index].fd,
        };
        if (landlock_add_rule_syscall(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &path_beneath, 0) != 0) {
            close(ruleset_fd);
            return fail_errno("failed to add Landlock path rule");
        }
    }

    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
        close(ruleset_fd);
        return fail_errno("failed to set no_new_privs");
    }
    if (landlock_restrict_self_syscall(ruleset_fd, 0) != 0) {
        close(ruleset_fd);
        return fail_errno("failed to restrict process with Landlock");
    }
    close(ruleset_fd);
    return 0;
}

int main(int argc, char **argv) {
    struct parsed_options options;
    struct policy_root roots[SOMIC_MAX_ROOTS];
    char self_proc_paths[SOMIC_SELF_PROC_ROOTS][PATH_MAX];
    size_t root_count = 0;
    char resolved_executable[PATH_MAX];
    int result;

    if (argc == 2 && strcmp(argv[1], "--version") == 0) {
        puts(SOMIC_FS_CONFINEMENT_VERSION);
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "--self-test") == 0) {
        if (require_landlock_abi() < 0) {
            return fail_errno("Landlock ABI 3 or newer is required");
        }
        puts(SOMIC_FS_CONFINEMENT_VERSION " landlock-abi-ok");
        return 0;
    }

    result = parse_options(argc, argv, &options);
    if (result != 0) return result;
    result = build_roots(&options, roots, &root_count, self_proc_paths);
    if (result != 0) return result;
    result = open_roots(roots, root_count);
    if (result != 0) return result;

    if (resolve_executable(argv[options.command_index], resolved_executable) != 0) {
        close_roots(roots, root_count);
        return fail_errno("failed to resolve target executable");
    }

    result = install_policy(roots, root_count);
    if (result != 0) {
        close_roots(roots, root_count);
        return result;
    }
    close_roots(roots, root_count);

    execve(resolved_executable, &argv[options.command_index], environ);
    return fail_errno("failed to execute confined target");
}
