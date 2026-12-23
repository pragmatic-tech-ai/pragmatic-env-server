/** The one home of the released descriptor's content digest, pinned by the descriptor and release tests (a deliberate edit
 *  at every descriptor change; the platform release and the tenant admin console's catalogue carry the same digest). */
export class EnvServerDescriptorPin
{
    public static readonly Digest = 'sha256:5bcb8168b08d11b3c427f8f6d0e2631b8288153a4f874c7671b2f84b3d9942f2'
}
