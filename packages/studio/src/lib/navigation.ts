import { createContext } from 'svelte';

interface ProjectNavigation {
  editing: boolean;
  switching: boolean;
}

/** Coordinate editor and project transitions within a single Studio layout. */
export const [getProjectNavigation, setProjectNavigation] = createContext<ProjectNavigation>();

/** Change the active store only after the server accepts the registered project. */
export async function activateProject(projectId: string) {
  const response = await fetch('/api/project/switch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId }),
  });
  return response.ok;
}

/** Drop the previous project's selection and approval on a Docs project switch. */
export function switchDocsHref(current: URL, project: string, query = ''): string | null {
  if (current.pathname !== '/docs' || current.searchParams.get('project') === project) return null;
  const params = new URLSearchParams({ project });
  if (query) params.set('q', query);
  return '/docs?' + params;
}

interface Destination {
  label: string;
  href: string;
  active: boolean;
  description: string;
}

/** Resolve Studio's main and section links together so deep links retain their parent. */
export function studioNavigation(path: string, projectId?: string | null) {
  const inPath = (prefix: string) => path === prefix || path.startsWith(prefix + '/');
  function tab(
    label: string,
    href: string,
    description: string,
    active = path === href,
  ): Destination {
    return { label, href, active, description };
  }
  const brain = [
    tab('Overview', '/brain/overview', 'Recent memories and decisions'),
    tab('Search', '/brain/search', 'Find project memories'),
    tab('Observations', '/brain/observations', 'Captured events'),
    tab('Decisions', '/brain/decisions', 'Choices and rationale'),
    tab('Patterns', '/brain/patterns', 'Recurring practices'),
    tab('Learnings', '/brain/learnings', 'Lessons from project work'),
    tab('Code', '/code', 'Explore symbols, communities and execution flows', inPath('/code')),
    tab('Link stats', '/brain/graph', 'Explore memory links'),
    tab('Project map', '/brain', 'Explore memory, code and tasks in 2D or 3D'),
  ];
  const tasks = [
    tab(
      'Tasks',
      '/tasks?view=kanban',
      'Task board, hierarchy and dependencies',
      path === '/tasks' || /^\/tasks\/T\d+$/i.test(path),
    ),
    tab('Blockers', '/brain/causal', 'Trace why a task is blocked'),
    tab('Pipeline', '/tasks/pipeline', 'View the delivery pipeline'),
    tab('Sessions', '/tasks/sessions', 'Review sessions'),
    tab('Agent dispatch', '/tasks/kanban', 'Manage agent assignments and dispatch'),
  ];
  if (projectId)
    tasks.push(
      tab(
        'Console',
        '/studio/' + encodeURIComponent(projectId),
        'Explore a saga and its work graph',
        inPath('/studio'),
      ),
    );
  const vault = [
    tab('Services & grants', '/settings/vault', 'Connected accounts and agent permissions'),
    tab('Provider keys', '/keys', 'Manage credentials for model providers'),
  ];
  const inTasks = inPath('/tasks') || inPath('/studio') || path === '/brain/causal';
  const inBrain = !inTasks && (inPath('/brain') || inPath('/code'));
  const inVault = vault.some((item) => item.active);
  const main = [
    tab('Brain', brain[0].href, 'Memory, code and connections', inBrain),
    tab('Docs', '/docs', 'Knowledge base and interactive pages', inPath('/docs')),
    tab('Tasks', tasks[0].href, 'Work, sessions and dispatch', inTasks),
    tab('Vault', vault[0].href, 'Service connections, grants and provider credentials', inVault),
    tab(
      'Projects',
      '/projects',
      'Manage registered projects',
      inPath('/projects') || inPath('/setup'),
    ),
  ];
  const section = inBrain ? brain : inTasks ? tasks : inVault ? vault : [];
  return { main, section };
}

/** Address one memory by project and ID, regardless of the currently filtered library. */
export function memoryHref(project: string, id: string): string {
  return '/docs?' + new URLSearchParams({ project, source: 'memory', id });
}

/** Open only node types for which Studio has a corresponding record view. */
export function mapSource(id: string, kind: string, project?: string | null): string | null {
  const [source, ...segments] = id.split(':');
  const key = segments.join(':');
  if (!key || key === '.' || key === '..') return null;
  if (source === 'brain' && project) return memoryHref(project, key);
  if (source === 'tasks' && kind === 'task' && /^T\d+$/.test(key)) return '/tasks/' + key;
  if (source === 'nexus') return '/code/symbol/' + encodeURIComponent(key);
  return null;
}
