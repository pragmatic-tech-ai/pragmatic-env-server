/** The one home of the released descriptor's content digest, pinned by the descriptor and release tests (a deliberate edit
 *  at every descriptor change; the platform release and the tenant admin console's catalogue carry the same digest). */
export class EnvServerDescriptorPin
{
    public static readonly Digest = 'sha256:c8aca7ffaf1eeb66d96a9a2d32bd4fa9f9a54d288aa8400a915dda88cca87e50'
}
