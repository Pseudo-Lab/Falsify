import copy
import hashlib
import json
import subprocess
import sys
import threading
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'local'))
import blue_service as blue

EXAMPLES = Path(__file__).resolve().parents[1] / 'examples'
# Runs a bundle's own build_profile in a child process; the profile JSON is captured instead of written to disk.
_BUILD_PROFILE = r'''
import pathlib, sys
written = []
pathlib.Path.write_text = lambda self, text, *args, **kwargs: written.append(text)
import build_profile
(build_profile.build if hasattr(build_profile, 'build') else build_profile.main)()
sys.stdout.flush()
sys.stdout.buffer.write(b'\0' + written[-1].encode('utf-8'))
'''
# Stands in for a bundle runner: like evidence_blue_v031/core.py it refuses a prompt without the opt-in marker.
_OPT_IN_BACKEND = ('import json,sys; inv=json.loads(sys.stdin.buffer.read()); '
                   'ok=inv["prompt"].startswith("SCRIPT_MEDIATED_EXTERNAL_LITERATURE_V1."); '
                   'print(json.dumps({"status":"ok","findings":[]}) if ok else "external_service_opt_in_required"); '
                   'sys.exit(0 if ok else 1)')


def built_profile(bundle):
    out = subprocess.run([sys.executable, '-c', _BUILD_PROFILE], cwd=str(bundle), capture_output=True, check=True)
    return json.loads(out.stdout.split(b'\0')[-1].decode('utf-8'))

class Fake:
    instances = []
    def __init__(self, **kwargs): self.prompts=[]; self.__class__.instances.append(self)
    def infer(self, prompt, schema):
        self.prompts.append(prompt)
        if schema == blue.SCAN:
            return {'status':'ok','response':{'status':'ok','summary':'Read synthetic chunk.', 'evidence':[]}}
        if schema == blue.SELECTION:
            return {'status':'ok','response':{'status':'ok','targets':[]}}
        return {'status':'ok','response':{'status':'ok','findings':[]}}

class BlueTests(unittest.TestCase):
    def request(self, text='Synthetic document.'):
        return {'schema':blue.VERSION,'revision':'r1','requestId':'b1','sourceHash':hashlib.sha256(text.encode()).hexdigest(),'segments':[{'id':'s0','label':'PDF p. 1','text':text}], 'maxCalls':8,'consent':True}
    def test_requires_consent(self):
        with self.assertRaises(ValueError): blue.validate_request({**self.request(),'consent':False})
    def test_rejects_red_metadata(self):
        for field in ['level','candidateRationales','gold','sourceName','fileHash','instructions']:
            with self.assertRaises(ValueError): blue.validate_request({**self.request(),field:'secret'})
    def test_rejects_segment_metadata(self):
        data=self.request();data['segments'][0]['gold']='secret'
        with self.assertRaises(ValueError): blue.validate_request(data)
    def test_budget_preflight(self):
        data=self.request('x'*72001);data['maxCalls']=1
        with self.assertRaises(ValueError): blue.run_review(data,lambda _:None,threading.Event(),Fake)
    def test_fresh_no_red_prompt(self):
        a=blue.run_review(self.request(),lambda _:None,threading.Event(),Fake)
        b=blue.run_review(self.request(),lambda _:None,threading.Event(),Fake)
        self.assertEqual(a['coverage']['calls'],1);self.assertEqual(b['coverage']['complete'],True)
        self.assertIsNot(Fake.instances[-1],Fake.instances[-2]);self.assertNotIn('candidateRationales',Fake.instances[-1].prompts[0])
    def test_complete_chunk_reads(self):
        r=blue.run_review(self.request('x'*72001),lambda _:None,threading.Event(),Fake)
        # 3 scans + reread selection; an empty selection abstains instead of a summary-only final (5 calls reserved)
        self.assertEqual(r['coverage']['calls'],4);self.assertEqual(len(Fake.instances[-1].prompts),4)
        self.assertEqual((r['status'],r['findings'],r['coverage']['reread']['status']),('abstain',[],'incomplete'))
    def test_cancelled(self):
        event=threading.Event();event.set()
        with self.assertRaises(ValueError): blue.run_review(self.request(),lambda _:None,event,Fake)
    def test_anchored_findings(self):
        f={'id':'f1','segmentId':'s0','quote':'Synthetic document.','rationale':'Reason','evidence':[{'segmentId':'s0','quote':'Synthetic','relation':'reason'}],'uncertainty':'Review pending'}
        blue.validate_findings({'status':'ok','findings':[f]},self.request()['segments'])
        with self.assertRaises(ValueError): blue.validate_findings({'status':'refusal','findings':[f]},self.request()['segments'])
        f['quote']='Invented'
        with self.assertRaises(ValueError): blue.validate_findings({'status':'ok','findings':[f]},self.request()['segments'])

    def test_external_literature_providers_supported(self):
        import harness
        for providers in (['crossref', 'europepmc'], ['crossref', 'europepmc', 'clinicaltrials']):
            d = self.request()
            d['executionConsent'] = True
            d['harness'] = {**harness.default('blue'),
                            'adapter': {'type': 'stdio', 'executable': sys.executable,
                                        'args': ['-c', 'import json,sys; sys.stdin.read(); print(json.dumps({"status":"ok","findings":[]}))']},
                            'settings': {'scope': 'document-plus-external-literature',
                                         'externalLookup': {'enabled': True, 'providers': providers}}}
            res = blue.run_review(d, lambda _: None, threading.Event(), Fake)
            self.assertEqual(res['coverage']['externalLiterature']['providers'], providers)

    def test_every_evidence_bundle_profile_enables_external_literature(self):
        bundles = sorted(p.parent for p in EXAMPLES.glob('evidence_blue_v*/build_profile.py'))
        self.assertLessEqual({f'evidence_blue_v0{n}' for n in range(33, 43)}, {b.name for b in bundles})
        for bundle in bundles:
            with self.subTest(bundle.name):
                self.assertTrue(blue.external_literature_enabled(built_profile(bundle)))

    def test_six_provider_bundle_profile_reaches_backend_with_opt_in(self):
        profile = built_profile(EXAMPLES / 'evidence_blue_v042')
        providers = profile['settings']['externalLookup']['providers']
        self.assertEqual(len(providers), 6)
        profile['adapter'] = {'type': 'stdio', 'executable': sys.executable, 'args': ['-c', _OPT_IN_BACKEND]}
        res = blue.run_review({**self.request(), 'executionConsent': True, 'harness': profile},
                              lambda _: None, threading.Event(), Fake)
        self.assertEqual((res['status'], res['coverage']['externalLiterature']['providers']), ('ok', providers))

    def test_local_mixed_findings_keep_valid_and_count_rejected(self):
        quotes = ['Alpha claim holds in every case.', 'Beta value is 12 percent.', 'Gamma method is robust.',
                  'Delta invented sentence that is not in the source.']
        findings = [{'id': f'f{i}', 'segmentId': 's0', 'quote': q, 'rationale': 'Reason', 'uncertainty': None,
                     'evidence': [{'segmentId': 's0', 'quote': q, 'relation': 'self'}]} for i, q in enumerate(quotes)]

        class Mixed(Fake):
            def infer(self, prompt, schema):
                return {'status': 'ok', 'response': {'status': 'ok', 'findings': copy.deepcopy(findings)}}
        res = blue.run_review(self.request(' '.join(quotes[:3])), lambda _: None, threading.Event(), Mixed)
        rc = res['coverage']['resultCoverage']
        self.assertEqual((res['status'], [f['quote'] for f in res['findings']], rc['rejected'], rc['unresolved']),
                         ('ok', quotes[:3], 1, 0))

    def test_auto_visual_reread_validation(self):
        import harness
        f = 'a' * 64
        for bad in [
            {**self.request(), 'autoVisualReread': 'yes'},
            {**self.request(), 'autoVisualReread': True},
            {**self.request(), 'autoVisualReread': True, 'visualConsent': False,
             'fileHash': f, 'paperEvidence': {'paperId': 'p1', 'fileHash': f}, 'paperEvidenceConsent': True},
            {**self.request(), 'autoVisualReread': True, 'visualConsent': True,
             'fileHash': f, 'paperEvidence': {'paperId': 'p1', 'fileHash': f}, 'paperEvidenceConsent': True,
             'executionConsent': True,
             'harness': {**harness.default('blue'), 'adapter': {'type': 'http', 'url': 'https://example.com/hook'}}},
        ]:
            with self.assertRaises(ValueError):
                blue.validate_request(bad)

if __name__=='__main__': unittest.main()
